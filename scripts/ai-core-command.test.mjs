import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { REPOSITORY, resolveCommand, createApi, audit, execute } from './ai-core-command.mjs';

const env = { GITHUB_REPOSITORY: REPOSITORY, GITHUB_ACTOR: 'Travelintrips',
  GITHUB_TRIGGERING_ACTOR: 'Travelintrips', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ID: '1234' };
const id = 'a1234567-1234-1234-1234-123456789abc';
const approvalId = 'b1234567-1234-1234-1234-123456789abc';
const resolve = inputs => resolveCommand({ inputs }, env);
const issue = { action: 'labeled', sender: { login: 'Travelintrips' }, label: { name: 'ai-audit' },
  issue: { number: 321, title: 'Audit trigger', body: 'Read-only test', user: { login: 'Travelintrips' } } };

function fakeApi({ ready = true, tasks = [], state404 = true, runs = [], initialStatus = 'WAITING', detailRepository = REPOSITORY, graphSnapshot = null } = {}) {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push({ path, ...options });
    if (path === '/healthz') return { status: 200, value: { status: 'ok' } };
    if (path === '/healthz/full') return { status: 200, value: { status: ready ? 'ok' : 'degraded', checks: { db: { status: ready ? 'ok' : 'fail' } } } };
    if (path.endsWith('/runtime-status')) return { status: 200, value: { ready, autonomous: { configured: true, running: true }, dependencies: { githubConfigured: true } } };
    if (path === '/ai/coding/tasks') return options.method === 'POST'
      ? { status: 201, value: { id, ...options.body } } : { status: 200, value: tasks };
    if (path === `/ai/coding/tasks/${id}`) return { status: 200, value: { task: { id, repository: detailRepository, status: 'PENDING' }, runs } };
    if (path === `/ai/coding/bridge/critical-approvals/${approvalId}`) {
      return { status: 200, value: { id: approvalId, taskId: id, actionType: 'WORKSTREAM_AI_HANDOFF', status: 'PENDING' } };
    }
    if (path === `/ai/coding/bridge/critical-approvals/${approvalId}/decision`) {
      return { status: 200, value: { accepted: true, approval: { id: approvalId, taskId: id, actionType: 'WORKSTREAM_AI_HANDOFF', status: 'EXECUTING' } } };
    }
    if (path.endsWith('/run')) return { status: 201, value: { id } };
    if (path.endsWith('/start')) return { status: 202, value: { cycle: { status: initialStatus } } };
    if (path.endsWith('/run-once')) return { status: 200, value: { status: 'ACTIVE', action: 'AUTO_APPROVE_TASK_GRAPH' } };
    if (path.endsWith('/task-graph')) return graphSnapshot
      ? { status: 200, value: graphSnapshot }
      : { status: 404, value: { error: 'Coding task graph not found' } };
    if (path.endsWith('/autonomous')) return { status: state404 ? 404 : 200, value: { status: 'COMPLETED', enabled: false } };
    return { status: 202, value: {} };
  };
  return { api, calls };
}

test('default dispatch audits without creating tasks', async () => {
  const f = fakeApi();
  const result = await execute(resolve({}), f.api);
  assert.equal(result.ready, true);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every(call => !call.method));
});
test('allowed edge health responses may be non-JSON without aborting the trigger', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    json: async () => { throw new SyntaxError('Unexpected token <'); },
  });
  const api = createApi('test-admin-secret', fetchImpl);
  const result = await api('/healthz', { allowed: [403, 503] });

  assert.equal(result.status, 403);
  assert.equal(result.value.status, 'edge_blocked');
});

test('edge-blocked public health probes do not block a ready authenticated control bridge', async () => {
  const api = async (path, options = {}) => {
    if (path === '/healthz' || path === '/healthz/full') {
      assert.deepEqual(options.allowed, [403, 503]);
      return { status: 403, value: { error: 'edge blocked' } };
    }
    if (path === '/ai/coding/bridge/runtime-status') {
      return {
        status: 200,
        value: {
          ready: true,
          autonomous: { configured: true, running: true },
          dependencies: { githubConfigured: true },
        },
      };
    }
    throw new Error('unexpected path');
  };

  const result = await audit(api);
  assert.equal(result.ready, true);
  assert.equal(result.health, 'edge_blocked');
  assert.equal(result.readiness, 'edge_blocked');
  assert.equal(result.result, 'READY_FOR_BOUNDED_TASKS');
});

test('audit exposes protected runtime dependency and self-heal diagnostics', async () => {
  const api = async (path) => {
    if (path === '/healthz' || path === '/healthz/full') {
      return { status: 403, value: { status: 'edge_blocked' } };
    }
    if (path === '/ai/coding/bridge/runtime-status') {
      return {
        status: 503,
        value: {
          ready: false,
          buildCommitSha: 'a'.repeat(40),
          autonomous: { configured: true, running: false },
          autonomousRecovery: {
            attempted: true,
            databaseReachable: false,
            recovered: false,
            reason: 'DATABASE_UNAVAILABLE',
          },
          dependencies: {
            githubConfigured: true,
            whatsapp: { baseUrl: true, apiKey: true, to: false },
            incomingSecretConfigured: true,
            allowedSendersConfigured: false,
          },
        },
      };
    }
    throw new Error('unexpected path');
  };

  const result = await audit(api);
  assert.equal(result.ready, false);
  assert.equal(result.runtimeHttpStatus, 503);
  assert.equal(result.autonomousRunning, false);
  assert.equal(result.autonomousRecovery.reason, 'DATABASE_UNAVAILABLE');
  assert.equal(result.githubConfigured, true);
  assert.equal(result.whatsappBaseUrlConfigured, true);
  assert.equal(result.whatsappApiKeyConfigured, true);
  assert.equal(result.whatsappTargetConfigured, false);
  assert.equal(result.incomingSecretConfigured, true);
  assert.equal(result.allowedSendersConfigured, false);
  assert.equal(result.buildCommitSha, 'a'.repeat(40));
});

test('degraded readiness remains visible and prevents submission', async () => {
  const f = fakeApi({ ready: false });
  const audit = await execute(resolve({}), f.api);
  assert.equal(audit.ready, false);
  assert.equal(audit.result, 'BLOCKED_RUNTIME_NOT_READY');
  await assert.rejects(execute(resolve({ action: 'submit', instruction: 'Add a unit test' }), f.api), /not ready/);
  assert.ok(f.calls.every(call => !call.method));
});
test('non-owner and unauthorized rerun are rejected', () => {
  for (const patch of [{ GITHUB_ACTOR: 'outsider' }, { GITHUB_TRIGGERING_ACTOR: 'outsider' }, { GITHUB_REPOSITORY: 'other/repo' }]) {
    assert.throws(() => resolveCommand({}, { ...env, ...patch }), /owner/);
  }
});
test('only owner-authored labeled issues are accepted', () => {
  const issueEnv = { ...env, GITHUB_EVENT_NAME: 'issues' };
  assert.equal(resolveCommand(issue, issueEnv).action, 'audit');
  const taskCommand = resolveCommand({ ...issue, label: { name: 'ai-task' } }, issueEnv);
  assert.equal(taskCommand.action, 'submit');
  assert.equal(taskCommand.maxCycles, 60);
  for (const bad of [
    { ...issue, sender: { login: 'outsider' } },
    { ...issue, label: { name: 'random-label' } },
    { ...issue, issue: { ...issue.issue, user: { login: 'outsider' } } },
    { ...issue, issue: { ...issue.issue, pull_request: {} } },
    { ...issue, action: 'edited' },
  ]) assert.throws(() => resolveCommand(bad, issueEnv), /owner-authorized/);
});
test('owner ai-task relabels create a fresh request while workflow reruns stay idempotent', () => {
  const taskEvent = { ...issue, label: { name: 'ai-task' } };
  const firstEnv = { ...env, GITHUB_EVENT_NAME: 'issues', GITHUB_RUN_ID: '1234' };
  const sameRunEnv = { ...firstEnv };
  const nextLabelEnv = { ...firstEnv, GITHUB_RUN_ID: '5678' };

  const first = resolveCommand(taskEvent, firstEnv);
  const rerun = resolveCommand(taskEvent, sameRunEnv);
  const relabeled = resolveCommand(taskEvent, nextLabelEnv);

  assert.equal(first.requestId, 'issue-321-run-1234');
  assert.equal(rerun.requestId, first.requestId);
  assert.equal(relabeled.requestId, 'issue-321-run-5678');
  assert.notEqual(relabeled.requestId, first.requestId);
});

test('autonomous E2E authority requires an explicit owner ai-task marker', () => {
  const issueEnv = { ...env, GITHUB_EVENT_NAME: 'issues' };
  const marked = {
    ...issue,
    label: { name: 'ai-task' },
    issue: {
      ...issue.issue,
      number: 777,
      title: 'Autonomous E2E canary',
      body: 'autonomous_e2e: true\nChange only the dedicated canary marker.',
    },
  };

  const taskCommand = resolveCommand(marked, issueEnv);
  assert.equal(taskCommand.action, 'submit');
  assert.equal(taskCommand.autonomousE2E, true);

  const ordinaryTask = resolveCommand({
    ...marked,
    issue: { ...marked.issue, body: 'Change only the dedicated canary marker.' },
  }, issueEnv);
  assert.equal(ordinaryTask.autonomousE2E, false);

  const auditCommand = resolveCommand({ ...marked, label: { name: 'ai-audit' } }, issueEnv);
  assert.equal(auditCommand.autonomousE2E, false);
});

test('owner handoff approval label is strictly bound to task and approval IDs', async () => {
  const issueEnv = { ...env, GITHUB_EVENT_NAME: 'issues' };
  const approvalIssue = {
    ...issue,
    label: { name: 'ai-handoff-approved' },
    issue: {
      ...issue.issue,
      number: 654,
      title: 'Approve bounded handoff',
      body: `task_id: ${id}\napproval_id: ${approvalId}`,
    },
  };
  const command = resolveCommand(approvalIssue, issueEnv);
  assert.equal(command.action, 'approve_handoff');
  assert.equal(command.taskId, id);
  assert.equal(command.approvalId, approvalId);

  const f = fakeApi({ tasks: [{ id, repository: REPOSITORY }] });
  const result = await execute(command, f.api);
  assert.equal(result.result, 'HANDOFF_APPROVED');
  assert.equal(result.accepted, true);
  const decision = f.calls.find(call => call.path.endsWith('/decision'));
  assert.equal(decision.method, 'POST');
  assert.deepEqual(decision.body, { decision: 'APPROVE', actor: 'github-owner' });
});

test('handoff approval issue rejects malformed identifiers', () => {
  const issueEnv = { ...env, GITHUB_EVENT_NAME: 'issues' };
  assert.throws(() => resolveCommand({
    ...issue,
    label: { name: 'ai-handoff-approved' },
    issue: { ...issue.issue, body: 'task_id: nope\napproval_id: also-nope' },
  }, issueEnv), /task_id/);
});

test('input budgets, IDs, instruction limits, and actions are validated', () => {
  for (const max_cycles of ['0', '4', '101', '5.5', 'NaN']) assert.throws(() => resolve({ max_cycles }), /max_cycles/);
  assert.throws(
    () => resolve({ action: 'submit', instruction: 'target_repository: Travelintrips/Unknown\nDo work' }),
    /not allowlisted/,
  );
  for (const request_id of ['../secret', 'a b', '${{secrets.ADMIN_API_KEY}}']) assert.throws(() => resolve({ request_id }), /request_id/);
  assert.throws(() => resolve({ action: 'deploy' }), /Invalid action/);
  assert.throws(() => resolve({ action: 'submit', instruction: '' }), /instruction/);
  assert.throws(() => resolve({ action: 'submit', instruction: 'x'.repeat(19001) }), /instruction/);
  assert.throws(() => resolve({ action: 'stop', task_id: '../main' }), /task_id/);
});
test('issue-triggered commands use a short bounded wait instead of holding GitHub Actions for 12 minutes', () => {
  const source = readFileSync(new URL('./ai-core-command.mjs', import.meta.url), 'utf8');
  assert.match(source, /DEFAULT_ISSUE_WAIT_MS = 2 \* 60 \* 1000/);
  assert.doesNotMatch(source, /12 \* 60 \* 1000/);
});

test('AI Task Hub can be selected as an explicitly allowlisted target repository', async () => {
  const targetRepository = 'Travelintrips/AI-Task-Hub';
  const f = fakeApi({ detailRepository: targetRepository });
  const command = resolve({
    action: 'submit',
    request_id: 'ai-task-target-test',
    instruction: 'target_repository: Travelintrips/AI-Task-Hub\nVerify Hostinger deployment',
  });
  const result = await execute(command, f.api);

  assert.equal(command.targetRepository, targetRepository);
  assert.equal(result.result, 'TASK_ACCEPTED_NOT_COMPLETED');
  const create = f.calls.find(call => call.path === '/ai/coding/tasks' && call.method === 'POST');
  assert.equal(create.body.repository, targetRepository);
  assert.equal(create.body.branch, 'main');
  const bridge = f.calls.find(call => call.path === '/ai/coding/bridge/commands' && call.method === 'POST');
  assert.equal(bridge.body.metadata.repository, targetRepository);
});

test('submission is bounded and accepted is not reported as completed', async () => {
  const f = fakeApi();
  const result = await execute(resolve({ action: 'submit', instruction: 'Add unit test', request_id: 'test-123' }), f.api);
  assert.equal(result.result, 'TASK_ACCEPTED_NOT_COMPLETED');
  assert.equal(result.productionApprovalRequired, false);
  const create = f.calls.find(call => call.path === '/ai/coding/tasks' && call.method === 'POST');
  assert.equal(create.body.repository, REPOSITORY);
  assert.equal(create.body.branch, 'develop');
  assert.match(create.body.instruction, /owner-authorized autonomous coding task/);
  assert.match(create.body.instruction, /DEV-FIRST is mandatory/);
  assert.equal(f.calls.find(call => call.path.endsWith('/start')).body.maxCycles, 5);
  assert.ok(!f.calls.some(call => /approve-merge|deploy/.test(call.path)));
  const bridge = f.calls.find(call => call.path === '/ai/coding/bridge/commands' && call.method === 'POST');
  assert.equal(bridge.body.authority.allowMerge, true);
  assert.equal(bridge.body.authority.allowProductionDeploy, false);
  assert.equal(bridge.body.metadata.autonomousE2E, false);
  assert.equal(bridge.body.metadata.ownerAuthorizedAutonomous, true);
});
test('explicit autonomous E2E mode never grants direct production deployment', async () => {
  const f = fakeApi();
  const command = {
    ...resolve({ action: 'submit', instruction: 'Update only docs/ai-core-autonomous-e2e-canary.md', request_id: 'e2e-test' }),
    autonomousE2E: true,
  };
  const result = await execute(command, f.api);
  const bridge = f.calls.find(call => call.path === '/ai/coding/bridge/commands' && call.method === 'POST');

  assert.equal(result.result, 'TASK_ACCEPTED_NOT_COMPLETED');
  assert.equal(result.productionApprovalRequired, false);
  assert.deepEqual(bridge.body.authority, {
    allowCommit: true,
    allowPush: true,
    allowMerge: true,
    allowProductionDeploy: false,
  });
  assert.equal(bridge.body.metadata.autonomousE2E, true);
  assert.match(bridge.body.instruction, /explicit owner-authorized autonomous E2E validation/);
});

test('production E2E canary runs once nightly at 23:00 WIB and supports manual dispatch', () => {
  const source = readFileSync(
    new URL('../.github/workflows/coding-control-plane-e2e-canary.yml', import.meta.url),
    'utf8',
  );

  assert.match(source, /workflow_dispatch:/);
  assert.match(source, /schedule:/);
  assert.match(source, /cron:\s*"0 16 \* \* \*"/);
  assert.doesNotMatch(source, /workflow_run:/);
  assert.match(source, /Check planner capacity/);
  assert.match(source, /Cleanup verification-only canary artifacts/);
});

test('successful production control-plane canary finalizes its verification-only task', () => {
  const source = readFileSync(
    new URL('../.github/workflows/coding-control-plane-e2e-canary.yml', import.meta.url),
    'utf8',
  );

  assert.match(source, /Finalize successful verification-only canary/);
  assert.match(source, /-X PATCH "\$API_BASE_URL\/ai\/coding\/tasks\/\$task"/);
  assert.match(source, /status:"COMPLETED"/);
  assert.match(source, /verification-only task/);
});

test('owner issue reruns surface a completed AI Core task as TASK_COMPLETED', async () => {
  const issueEnv = { ...env, GITHUB_EVENT_NAME: 'issues' };
  const command = resolveCommand({ ...issue, label: { name: 'ai-task' } }, issueEnv);
  const instruction = command.instruction + "\n\nExecution policy: This is an owner-authorized autonomous coding task. DEV-FIRST is mandatory: implement on an isolated branch targeting develop, run regression tests and full CI, verify exact DEV deployment and smoke tests, then request a separate reviewed promotion to main. Never deploy to production from this task or bypass approvals, secrets, branch rules, or destructive-operation safeguards.";
  const f = fakeApi({
    tasks: [{ id, repository: REPOSITORY, projectName: 'GitHub Trigger issue-321-run-1234', instruction }],
    state404: false,
  });
  const result = await execute(command, f.api, { waitMs: 0 });
  assert.equal(result.result, 'TASK_COMPLETED');
  assert.equal(result.autonomousStatus, 'COMPLETED');
  assert.ok(!f.calls.some(call => call.path.endsWith('/start')));
});

test('matching request reruns do not recreate or restart completed tasks', async () => {
  const command = resolve({ action: 'submit', instruction: 'Add unit test', request_id: 'stable' });
  const first = fakeApi();
  await execute(command, first.api);
  const created = first.calls.find(call => call.path === '/ai/coding/tasks' && call.method === 'POST').body;
  const second = fakeApi({ tasks: [{ id, ...created }], state404: false });
  const result = await execute(command, second.api);
  assert.equal(result.result, 'EXISTING_TASK_NOT_RESTARTED');
  assert.ok(!second.calls.some(call => call.path.endsWith('/start')));
  assert.ok(!second.calls.some(call => call.path === '/ai/coding/tasks' && call.method === 'POST'));
});
test('request IDs cannot silently change an instruction', async () => {
  const f = fakeApi({ tasks: [{ id, repository: REPOSITORY, projectName: 'GitHub Trigger stable', instruction: 'old instruction' }] });
  await assert.rejects(execute(resolve({ action: 'submit', instruction: 'new', request_id: 'stable' }), f.api), /different instruction/);
  assert.ok(f.calls.every(call => !call.method));
});
test('status and stop require a task from the allowlisted repository', async () => {
  const f = fakeApi({ tasks: [{ id, repository: 'other/repo' }] });
  await assert.rejects(execute(resolve({ action: 'stop', task_id: id }), f.api), /does not belong/);
  assert.ok(f.calls.every(call => !call.method));
  const valid = fakeApi({ tasks: [{ id, repository: REPOSITORY }] });
  assert.equal((await execute(resolve({ action: 'stop', task_id: id }), valid.api)).result, 'STOP_REQUESTED');
});

test('owner can advance one autonomous cycle through the existing status action', async () => {
  const f = fakeApi({ tasks: [{ id, repository: REPOSITORY }] });
  const command = resolve({
    action: 'status',
    task_id: id,
    instruction: 'RUN_AUTONOMOUS_CYCLE',
  });
  const result = await execute(command, f.api);

  assert.equal(result.result, 'CYCLE_EXECUTED');
  assert.equal(result.taskId, id);
  assert.equal(result.cycle.action, 'AUTO_APPROVE_TASK_GRAPH');
  const call = f.calls.find(item => item.path.endsWith('/autonomous/run-once'));
  assert.equal(call.method, 'POST');
  assert.deepEqual(call.body, {});
});

test('owner can inspect a task graph without mutating it', async () => {
  const graphSnapshot = {
    graph: { id: approvalId, taskId: id, status: 'RUNNING' },
    workstreams: [{
      id: 'c1234567-1234-1234-1234-123456789abc',
      key: 'deploy-dev',
      status: 'FAILED',
      attemptCount: 2,
      errorMessage: 'missing host credential',
      baseSha: 'a'.repeat(40),
      dependencies: [],
      resultJson: {
        workstreamAiExecution: {
          status: 'CANDIDATE_READY',
          reviewStatus: 'PENDING',
          nextAction: 'REVIEW_WORKSTREAM',
          jobId: 123,
        },
      },
    }],
  };
  const f = fakeApi({
    tasks: [{ id, repository: REPOSITORY }],
    graphSnapshot,
  });
  const result = await execute(resolve({
    action: 'status',
    task_id: id,
    instruction: 'INSPECT_TASK_GRAPH',
  }), f.api);

  assert.equal(result.result, 'TASK_GRAPH_INSPECTED');
  assert.equal(result.graph.status, 'RUNNING');
  assert.equal(result.workstreams[0].key, 'deploy-dev');
  assert.equal(result.workstreams[0].status, 'FAILED');
  assert.equal(result.workstreams[0].aiExecution.status, 'CANDIDATE_READY');
  const call = f.calls.find(item => item.path.endsWith('/task-graph'));
  assert.equal(call.method, undefined);
  assert.deepEqual(call.allowed, [404]);
});
test('public health probes omit the admin header used on protected coding routes', async () => {
  const calls = [];
  const api = createApi('secret', async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ status: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  await api('/healthz');
  await api('/healthz/full');
  await api('/ai/coding/tasks');

  assert.equal(calls[0].options.headers['x-admin-api-key'], undefined);
  assert.equal(calls[1].options.headers['x-admin-api-key'], undefined);
  assert.equal(calls[2].options.headers['x-admin-api-key'], 'secret');
  for (const call of calls) {
    assert.equal(call.options.headers.Accept, 'application/json');
    assert.equal(call.options.headers['User-Agent'], 'CST-AI-Core-GitHub-Trigger/1.0');
  }
});

test('API fixes the destination, disallows redirects, and JSON-encodes instructions', async () => {
  const seen = [];
  const api = createApi('test-secret', async (url, options) => { seen.push({ url, options }); return { ok: true, status: 201, json: async () => ({ id }) }; });
  const instruction = '$(touch /tmp/unsafe); `echo unsafe` ${{ secrets.X }}';
  await api('/ai/coding/tasks', { method: 'POST', body: { instruction } });
  assert.equal(seen[0].url, 'https://aicore.cstlogistic.co.id/api/ai/coding/tasks');
  assert.equal(seen[0].options.redirect, 'error');
  assert.equal(JSON.parse(seen[0].options.body).instruction, instruction);
  await assert.rejects(api('//attacker.example'), /scope/);
  await assert.rejects(api('/ai/coding/../../secrets'), /scope/);
});
test('GET probes retry transient transport failures but protected mutations stay single-shot', async () => {
  let getCalls = 0;
  const getApi = createApi('test-secret', async () => {
    getCalls++;
    if (getCalls === 1) throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
  });
  const result = await getApi('/healthz');
  assert.equal(result.status, 200);
  assert.equal(getCalls, 2);

  let postCalls = 0;
  const postApi = createApi('test-secret', async () => {
    postCalls++;
    throw new TypeError('fetch failed');
  });
  await assert.rejects(
    postApi('/ai/coding/tasks', { method: 'POST', body: {} }),
    /fetch failed/,
  );
  assert.equal(postCalls, 1);
});

test('idempotent bridge command retries transient transport and 5xx failures', async () => {
  let transportCalls = 0;
  const transportApi = createApi('test-secret', async () => {
    transportCalls++;
    if (transportCalls < 3) throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => ({ created: false }) };
  });
  const transportResult = await transportApi('/ai/coding/bridge/commands', {
    method: 'POST',
    body: { externalCommandId: 'issue-528' },
  });
  assert.equal(transportResult.status, 200);
  assert.equal(transportCalls, 3);

  let statusCalls = 0;
  const statusApi = createApi('test-secret', async () => {
    statusCalls++;
    if (statusCalls === 1) {
      return { ok: false, status: 503, json: async () => ({ error: 'temporary' }) };
    }
    return { ok: true, status: 200, json: async () => ({ created: false }) };
  });
  const statusResult = await statusApi('/ai/coding/bridge/commands', {
    method: 'POST',
    body: { externalCommandId: 'issue-528' },
  });
  assert.equal(statusResult.status, 200);
  assert.equal(statusCalls, 2);
});

test('failed mutations are not retried and secret bodies are not logged', async () => {
  let calls = 0;
  const api = createApi('test-secret', async () => { calls++; return { ok: false, status: 401, json: async () => ({ secret: 'never-show-this' }) }; });
  await assert.rejects(api('/ai/coding/tasks', { method: 'POST', body: {} }), error => /HTTP 401/.test(error.message) && !error.message.includes('never-show-this'));
  assert.equal(calls, 1);
});
test('missing admin credential is rejected before network use', () => {
  assert.throws(() => createApi(''), /not configured/);
});

test('a fresh task starts analysis before enabling the autonomous runtime', async () => {
  const f = fakeApi();
  await execute(resolve({ action: 'submit', instruction: 'Add test' }), f.api);
  const analyzer = f.calls.findIndex(call => call.path.endsWith('/run'));
  const autonomous = f.calls.findIndex(call => call.path.endsWith('/start'));
  assert.ok(analyzer >= 0 && analyzer < autonomous);
});
test('interrupted submissions reuse running analysis instead of starting it again', async () => {
  const f = fakeApi({ runs: [{ id, status: 'RUNNING', agentName: 'Repository Analyzer' }] });
  await execute(resolve({ action: 'submit', instruction: 'Add test' }), f.api);
  assert.ok(!f.calls.some(call => call.path.endsWith('/run')));
  assert.ok(f.calls.some(call => call.path.endsWith('/start')));
});
test('failed analysis is not silently restarted', async () => {
  const f = fakeApi({ runs: [{ id, status: 'FAILED', agentName: 'Repository Analyzer' }] });
  await assert.rejects(execute(resolve({ action: 'submit', instruction: 'Add test' }), f.api), /no active analysis/);
  assert.ok(!f.calls.some(call => call.path.endsWith('/run') || call.path.endsWith('/start')));
});
test('an immediately blocked autonomous cycle is not reported as accepted', async () => {
  const f = fakeApi({ initialStatus: 'BLOCKED' });
  const result = await execute(resolve({ action: 'submit', instruction: 'Add test' }), f.api);
  assert.equal(result.result, 'TASK_BLOCKED');
  assert.equal(result.initialStatus, 'BLOCKED');
});
