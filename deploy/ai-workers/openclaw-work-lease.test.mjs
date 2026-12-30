import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenClawWorkLeaseHeartbeat, openClawWorkHeartbeatIntervalMs } from './openclaw-work-lease.mjs';

const work = (overrides = {}) => ({
  commandId: '11111111-1111-4111-8111-111111111111',
  claimToken: '22222222-2222-4222-8222-222222222222',
  leaseSeconds: 90,
  commandType: 'INSTRUCTION',
  receivedAt: '2026-12-29T08:00:00.000Z',
  metadata: { claimedAt: '2026-12-29T08:00:01.000Z' },
  ...overrides,
});
const response = (status, body = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
});
const noTimer = {
  setIntervalFn: () => ({ unref() {} }),
  clearIntervalFn: () => undefined,
};

test('heartbeat interval stays within one third of the bounded claim lease', () => {
  assert.equal(openClawWorkHeartbeatIntervalMs(60), 20_000);
  assert.equal(openClawWorkHeartbeatIntervalMs(180), 60_000);
  assert.equal(openClawWorkHeartbeatIntervalMs(300), 60_000);
  assert.equal(openClawWorkHeartbeatIntervalMs(1), 20_000);
  assert.equal(openClawWorkHeartbeatIntervalMs(Number.NaN), 60_000);
});

test('renews the command claim before publishing a progress heartbeat', async () => {
  const calls = [];
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work(), clientId: 'gcp-openclaw-main', now: () => 100_000, ...noTimer,
    request: async (path, init) => {
      calls.push({ path, body: JSON.parse(init.body) });
      return path.endsWith('/renew') ? response(200, { renewed: true }) : response(200, { responseId: 'response-1' });
    },
  });
  assert.deepEqual(await monitor.start(), { status: 'renewed' });
  assert.equal(calls.length, 2);
  assert.match(calls[0].path, /\/renew$/);
  assert.match(calls[1].path, /\/progress$/);
  assert.equal(calls[0].body.clientId, 'gcp-openclaw-main');
  assert.equal(calls[0].body.claimToken, work().claimToken);
  assert.equal(calls[0].body.leaseSeconds, 90);
  assert.match(calls[1].body.message, /claim=2026-12-29T08:00:01.000Z/);
  assert.match(calls[1].body.message, /heartbeat=1/);
  monitor.stop();
});

test('continues lease renewal when a rolling deployment has not exposed the progress route yet', async () => {
  const calls = [];
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work(), clientId: 'gcp-openclaw-main', now: () => 100_000, ...noTimer,
    request: async (path) => {
      calls.push(path);
      return path.endsWith('/renew') ? response(200, { renewed: true }) : response(404, {});
    },
  });
  assert.deepEqual(await monitor.start(), { status: 'renewed' });
  assert.equal(monitor.progressUnavailable, true);
  assert.deepEqual(await monitor.heartbeatNow(), { status: 'renewed' });
  assert.equal(calls.filter((path) => path.endsWith('/renew')).length, 2);
  assert.equal(calls.filter((path) => path.endsWith('/progress')).length, 1);
  monitor.stop();
});

test('keeps a confirmed lease valid when the advisory progress write times out', async () => {
  const calls = [];
  const errors = [];
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work(), clientId: 'openclaw-pc-worker-dev', now: () => 100_000, ...noTimer,
    onError: error => errors.push(error.message),
    request: async path => {
      calls.push(path);
      if (path.endsWith('/renew')) return response(200, { renewed: true });
      throw new Error('progress timeout');
    },
  });
  assert.deepEqual(await monitor.start(), { status: 'renewed' });
  assert.equal(monitor.leaseValid, true);
  assert.equal(monitor.progressUnavailable, true);
  assert.equal(errors.length, 1);
  assert.deepEqual(await monitor.heartbeatNow(), { status: 'renewed' });
  assert.equal(calls.filter(path => path.endsWith('/renew')).length, 2);
  assert.equal(calls.filter(path => path.endsWith('/progress')).length, 1);
  monitor.stop();
});

test('fences the worker immediately when the claim renewal is rejected', async () => {
  let lostReason = null;
  let progressCalls = 0;
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work(), clientId: 'gcp-openclaw-main', onLeaseLost: (reason) => { lostReason = reason; }, ...noTimer,
    request: async (path) => {
      if (path.endsWith('/renew')) return response(409, {});
      progressCalls += 1;
      return response(200, {});
    },
  });
  assert.deepEqual(await monitor.start(), { status: 'lost' });
  assert.equal(monitor.leaseLost, true);
  assert.equal(lostReason, 'CLAIM_REJECTED');
  assert.equal(progressCalls, 0);
  monitor.stop();
});

test('fences the worker when a unique progress event is rejected by the claim guard', async () => {
  let lostReason = null;
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work(), clientId: 'gcp-openclaw-main', onLeaseLost: (reason) => { lostReason = reason; }, ...noTimer,
    request: async (path) => path.endsWith('/renew') ? response(200, { renewed: true }) : response(409, {}),
  });
  assert.deepEqual(await monitor.start(), { status: 'lost' });
  assert.equal(monitor.leaseLost, true);
  assert.equal(lostReason, 'PROGRESS_REJECTED');
  monitor.stop();
});

test('stops execution after repeated renewal failure reaches the lease safety margin', async () => {
  let now = 0;
  let lostReason = null;
  let renewCount = 0;
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work({ leaseSeconds: 90 }), clientId: 'gcp-openclaw-main', now: () => now,
    onLeaseLost: (reason) => { lostReason = reason; }, ...noTimer,
    request: async (path) => {
      if (path.endsWith('/renew')) {
        renewCount += 1;
        return renewCount === 1 ? response(200, { renewed: true }) : response(503, {});
      }
      return response(200, {});
    },
  });
  assert.deepEqual(await monitor.start(), { status: 'renewed' });
  now = 60_000;
  assert.deepEqual(await monitor.heartbeatNow(), { status: 'error' });
  now = 80_000;
  assert.deepEqual(await monitor.heartbeatNow(), { status: 'lost' });
  assert.equal(monitor.leaseLost, true);
  assert.equal(lostReason, 'LATE_RENEWAL_AFTER_DEADLINE');
  monitor.stop();
});

test('does not renew or report progress for DEV_CONTINUITY_WATCH commands', async () => {
  let calls = 0;
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work({ commandType: 'DEV_CONTINUITY_WATCH' }), clientId: 'gcp-openclaw-main', ...noTimer,
    request: async () => { calls += 1; return response(200, { renewed: true }); },
  });
  assert.equal(monitor.enabled, false);
  assert.deepEqual(await monitor.start(), { status: 'disabled' });
  assert.equal(calls, 0);
});

test('suppresses overlapping heartbeat requests', async () => {
  let resolveRenew;
  let calls = 0;
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work(), clientId: 'gcp-openclaw-main', ...noTimer,
    request: async (path) => {
      calls += 1;
      if (path.endsWith('/renew')) return await new Promise((resolve) => { resolveRenew = resolve; });
      return response(200, {});
    },
  });
  const first = monitor.start();
  assert.deepEqual(await monitor.heartbeatNow(), { status: 'skipped' });
  resolveRenew(response(200, { renewed: true }));
  assert.deepEqual(await first, { status: 'renewed' });
  assert.equal(calls, 2);
  monitor.stop();
});
import { readFileSync } from 'node:fs';

test('OpenClaw supervisor renews the claim, emits progress, and suppresses stale results', () => {
  const source = readFileSync(new URL('./openclaw-supervisor.mjs', import.meta.url), 'utf8');
  assert.match(source, /createOpenClawWorkLeaseHeartbeat/);
  assert.match(source, /const leaseStart = await workHeartbeat\.start\(\)/);
  assert.match(source, /leaseStart\.status !== "renewed" && !leaseExempt/);
  assert.match(source, /if \(workHeartbeat\.leaseLost\)/);
  assert.match(source, /workHeartbeat\.stop\(\)/);
});
test('Core AI exposes progress reporting behind the scoped work claim route', () => {
  const routeSource = readFileSync(new URL('../../artifacts/api-server/src/routes/agent-runtime.ts', import.meta.url), 'utf8');
  const marker = routeSource.indexOf('"/ai/agent-runtime/work/:commandId/progress"');
  assert.ok(marker >= 0, 'scoped progress route must exist');
  const route = routeSource.slice(marker, marker + 2_500);
  const schemaMarker = routeSource.indexOf('const ExternalAgentWorkProgressRequest');
  assert.ok(schemaMarker >= 0, 'progress request schema must exist');
  const schema = routeSource.slice(schemaMarker, schemaMarker + 700);
  assert.match(route, /requireAgentServiceScope\("agent:work"\)/);
  assert.match(route, /ExternalAgentWorkProgressRequest\.safeParse/);
  assert.match(route, /recordClaimedCodingBridgeProgress/);
  assert.match(schema, /claimToken/);
});

test('Core AI progress persistence is fenced by client, claim token, and lease expiry', () => {
  const serviceSource = readFileSync(new URL('../../artifacts/api-server/src/services/localCodingControlBridgeService.ts', import.meta.url), 'utf8');
  const marker = serviceSource.indexOf('export async function recordClaimedCodingBridgeProgress');
  assert.ok(marker >= 0, 'claim-bound progress persistence must exist');
  const service = serviceSource.slice(marker, marker + 3_000);
  assert.match(service, /assignedClientId/);
  assert.match(service, /claimToken/);
  assert.match(service, /claimLeaseExpiresAt/);
  assert.match(service, /NOW\(\)/);
});
test('does not execute supervisor work when the initial lease renewal is not confirmed', () => {
  const source = readFileSync(new URL('./openclaw-supervisor.mjs', import.meta.url), 'utf8');
  assert.match(source, /const leaseStart = await workHeartbeat\.start\(\)/);
  assert.match(source, /leaseStart\.status !== "renewed" && !leaseExempt/);
  assert.match(source, /claim renewal not positively confirmed; suppressing execution/);
});

test('fences the lease at its independent deadline while a renewal request remains in flight', async () => {
  let now = 0;
  let deadlineCallback = null;
  let lostReason = null;
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work({ leaseSeconds: 60 }),
    clientId: 'gcp-openclaw-main',
    now: () => now,
    ...noTimer,
    setTimeoutFn: (fn) => { deadlineCallback = fn; return { unref() {} }; },
    clearTimeoutFn: () => { deadlineCallback = null; },
    request: async () => await new Promise(() => undefined),
    onLeaseLost: (reason) => { lostReason = reason; },
  });
  void monitor.start();
  assert.equal(typeof deadlineCallback, 'function');
  now = 45_000;
  deadlineCallback();
  assert.equal(monitor.leaseLost, true);
  assert.equal(lostReason, 'LEASE_RENEWAL_DEADLINE');
  monitor.stop();
});

test('rejects a renewal response that arrives after the absolute lease deadline', async () => {
  let now = 0;
  let resolveRenew;
  let lostReason = null;
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work({ leaseSeconds: 60 }),
    clientId: 'gcp-openclaw-main',
    now: () => now,
    ...noTimer,
    setTimeoutFn: () => ({ unref() {} }),
    clearTimeoutFn: () => undefined,
    request: async () => await new Promise((resolve) => { resolveRenew = resolve; }),
    onLeaseLost: (reason) => { lostReason = reason; },
  });
  const pending = monitor.start();
  now = 45_000;
  resolveRenew(response(200, { renewed: true }));
  assert.deepEqual(await pending, { status: 'lost' });
  assert.equal(monitor.leaseLost, true);
  assert.equal(lostReason, 'LATE_RENEWAL_AFTER_DEADLINE');
  monitor.stop();
});

test('rejects a renewal whose response body resolves after the lease deadline', async () => {
  let now = 0;
  let resolveBody;
  let lostReason = null;
  let progressCalls = 0;
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work({ leaseSeconds: 60 }),
    clientId: 'gcp-openclaw-main',
    now: () => now,
    ...noTimer,
    setTimeoutFn: () => ({ unref() {} }),
    clearTimeoutFn: () => undefined,
    request: async (path) => {
      if (path.endsWith('/renew')) return {
        ok: true, status: 200,
        json: async () => await new Promise(resolve => { resolveBody = resolve; }),
      };
      if (path.endsWith('/progress')) progressCalls += 1;
      return response(200, {});
    },
    onLeaseLost: reason => { lostReason = reason; },
  });
  const pending = monitor.start();
  await Promise.resolve();
  await Promise.resolve();
  now = 45_000;
  resolveBody({ renewed: true });
  assert.deepEqual(await pending, { status: 'lost' });
  assert.equal(monitor.leaseLost, true);
  assert.equal(lostReason, 'LATE_RENEWAL_BODY_AFTER_DEADLINE');
  assert.equal(progressCalls, 0);
  monitor.stop();
});

test('leaseValid is deadline-aware even before the deadline timer callback executes', async () => {
  let now = 0;
  const monitor = createOpenClawWorkLeaseHeartbeat({
    work: work({ leaseSeconds: 60 }),
    clientId: 'gcp-openclaw-main',
    now: () => now,
    ...noTimer,
    setTimeoutFn: () => ({ unref() {} }),
    clearTimeoutFn: () => undefined,
    request: async () => response(200, { renewed: true }),
  });
  assert.equal(monitor.leaseValid, false);
  assert.deepEqual(await monitor.start(), { status: 'renewed' });
  assert.equal(monitor.leaseValid, true);
  now = 45_000;
  assert.equal(monitor.leaseLost, false);
  assert.equal(monitor.leaseValid, false);
  monitor.stop();
});
