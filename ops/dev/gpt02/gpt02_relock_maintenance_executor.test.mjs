import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  MAINTENANCE_BUDGET, MAINTENANCE_IDENTITY, runMaintenanceExecutor,
  safeMaintenanceFailureCode, validInputMetadata, validateMaintenanceCredentials,
} from './gpt02_relock_maintenance_executor.mjs';

// Synthetic values only. No filesystem credential, network, SQL server,
// systemd invocation, role change or secret generation is used by these tests.
const credential = () => ({
  database: 'postgres', host: 'db.xssrfshdrtdfupgqwfdw.supabase.co',
  password: 'SYNTHETIC_TEST_ONLY_'.repeat(4), port: 5432,
  projectRef: 'xssrfshdrtdfupgqwfdw', sslMode: 'verify-full',
  user: 'dev_gpt02_relock_executor',
});
const environment = () => ({
  APP_ENV: 'development', NODE_ENV: 'development',
  CREDENTIALS_DIRECTORY: MAINTENANCE_IDENTITY.credentialDirectory,
  GPT02_TASK183_RELOCK_REUSE_ENABLED: 'false',
});
const identity = () => ({
  actor: 'dev_gpt02_relock_executor', effective_actor: 'dev_gpt02_relock_executor',
  database: 'postgres', rolcanlogin: true, rolconnlimit: 1,
  rolinherit: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false,
  rolreplication: false, rolbypassrls: false, no_memberships: true,
  writer_a: true, writer_b: true, reader_a: true, reader_b: true,
});

function harness(options = {}) {
  const trace = [];
  let clientConfig;
  let reads = 0;
  const stdout = [], stderr = [];
  const client = Object.assign(new EventEmitter(), {
    async connect() {
      trace.push('connect');
      if (options.idleError) {
        await new Promise(resolve => setImmediate(() => {
          client.emit('error', new Error('PRIVATE_IDLE_ERROR_SECRET'));
          resolve();
        }));
      }
    },
    async query(request) {
      const sql = typeof request === 'string' ? request : request.text;
      const timeout = typeof request === 'string' ? clientConfig.query_timeout : request.query_timeout;
      let kind;
      if (sql.includes('AS effective_actor')) kind = 'identity';
      else if (sql.includes("to_regprocedure('gpt02_relock_audit.relock_expired")) kind = 'writerCatalog';
      else if (sql.includes("to_regprocedure('gpt02_relock_audit.relock_reader")) kind = 'readerCatalog';
      else if (sql === 'SELECT gpt02_relock_audit.relock_expired_phase_a() AS count') kind = 'writerA';
      else if (sql === 'SELECT gpt02_relock_audit.relock_expired_phase_b() AS count') kind = 'writerB';
      else if (sql === 'SELECT gpt02_relock_audit.relock_reader_phase_a() AS count') kind = 'readerA';
      else if (sql === 'SELECT gpt02_relock_audit.relock_reader_phase_b() AS count') kind = 'readerB';
      else if (sql.includes('scoped_roles')) kind = 'scopedRoles';
      else throw new Error('UNEXPECTED_SQL_OR_TRANSACTION_WRAPPER');
      trace.push({ kind, timeout });
      if (options.failAt === kind) throw new Error(options.rawError || 'PRIVATE_DB_ERROR');
      if (kind === 'identity') return { rows: [options.identity || identity()] };
      if (kind === 'writerCatalog') return { rows: [{ phase_a: true, phase_b: true }] };
      if (kind === 'readerCatalog') return { rows: [options.readerCatalog || { phase_a: true, phase_b: true }] };
      if (kind === 'scopedRoles') return { rows: [{ scoped_roles: 0 }] };
      return { rows: [{ count: options.counts?.[kind] ?? 0 }] };
    },
    async end() {
      trace.push('end');
      if (options.closeEventError) {
        await new Promise(resolve => setImmediate(() => {
          client.emit('error', new Error('PRIVATE_CLOSE_ERROR_SECRET'));
          resolve();
        }));
      }
      if (options.stallClose) return new Promise(() => {});
      if (options.failClose) throw new Error('PRIVATE_CLOSE_ERROR');
    },
    connection: { stream: { destroy() { trace.push('destroy'); } } },
  });
  return {
    trace, stdout, stderr,
    get reads() { return reads; },
    get config() { return clientConfig; },
    run(overrides = {}) {
      return runMaintenanceExecutor({
        argv: [], env: environment(),
        readInputs: () => { reads++; return { credential: credential(), ca: 'SYNTHETIC_CA' }; },
        createClient: config => { clientConfig = config; return client; },
        output: { stdout: text => stdout.push(text), stderr: text => stderr.push(text) },
        ...overrides,
      });
    },
  };
}
const queries = runner => runner.trace.filter(x => typeof x === 'object').map(x => x.kind);
function denied(runner, reason) {
  assert.deepEqual(runner.stdout, []);
  assert.equal(runner.stderr.length, 1);
  const result = JSON.parse(runner.stderr[0]);
  assert.equal(result.reason, reason);
  assert.equal(result.stage, 'FAILED');
  assert.equal(result.authorizationGranted, false);
  assert.equal(result.signingPermitted, false);
  assert.equal(result.dispatchPermitted, false);
  assert.equal(result.releaseDecision, 'NO_GO');
}

test('maintenance credential binds only the dedicated DEV identity and verified TLS', () => {
  assert.equal(validateMaintenanceCredentials(credential()), true);
  for (const changes of [
    { user: 'dev_gpt02_relock_catalog_auditor' }, { user: 'postgres' },
    { host: 'localhost' }, { projectRef: 'production' }, { port: 6543 },
    { database: 'other' }, { sslMode: 'require' }, { password: '' },
    { password: 'X'.repeat(45) + '\n' }, { connectionString: 'not-supported' },
  ]) assert.throws(() => validateMaintenanceCredentials({ ...credential(), ...changes }), /RELOCK_/);
  assert.throws(() => validateMaintenanceCredentials(null), /SHAPE_INVALID/);
});

test('arguments, wrong environment, Task183 and alternate directories fail before custody read', async () => {
  for (const [changes, reason] of [
    [{ argv: ['--apply'] }, 'RELOCK_MAINTENANCE_ARGUMENTS_INVALID'],
    [{ env: { ...environment(), APP_ENV: 'production' } }, 'RELOCK_EXPLICIT_DEV_MODE_REQUIRED'],
    [{ env: { ...environment(), NODE_ENV: 'production' } }, 'RELOCK_EXPLICIT_DEV_MODE_REQUIRED'],
    [{ env: { ...environment(), GPT02_TASK183_RELOCK_REUSE_ENABLED: 'true' } }, 'RELOCK_MAINTENANCE_TASK183_NOT_ALLOWED'],
    [{ env: { ...environment(), CREDENTIALS_DIRECTORY: '/tmp/credentials' } }, 'RELOCK_SYSTEMD_CREDENTIALS_REQUIRED'],
    [{ env: { ...environment(), CREDENTIALS_DIRECTORY: '/run/credentials/other.service' } }, 'RELOCK_SYSTEMD_CREDENTIALS_REQUIRED'],
  ]) {
    const runner = harness();
    assert.equal(await runner.run(changes), 3);
    assert.equal(runner.reads, 0);
    assert.deepEqual(runner.trace, []);
    denied(runner, reason);
  }
});

test('wrong native session or effective identity denies every cleanup query', async () => {
  for (const changes of [{ actor: 'postgres' }, { effective_actor: 'postgres' }, { database: 'other' }]) {
    const runner = harness({ identity: { ...identity(), ...changes } });
    assert.equal(await runner.run(), 3);
    assert.deepEqual(queries(runner), ['identity']);
    assert.equal(runner.trace.at(-1), 'end');
    denied(runner, 'RELOCK_NATIVE_DATABASE_IDENTITY_INVALID');
  }
});

test('membership, privilege flags and connection-limit drift fail before maintenance', async () => {
  for (const changes of [
    { no_memberships: false }, { rolsuper: true }, { rolcreaterole: true },
    { rolcreatedb: true }, { rolreplication: true }, { rolbypassrls: true },
    { rolinherit: true }, { rolconnlimit: -1 }, { rolcanlogin: false },
  ]) {
    const runner = harness({ identity: { ...identity(), ...changes } });
    assert.equal(await runner.run(), 3);
    assert.deepEqual(queries(runner), ['identity']);
    denied(runner, 'RELOCK_MAINTENANCE_ROLE_ATTRIBUTES_INVALID');
  }
});

test('all four exact function permissions are required before any mutation', async () => {
  for (const name of ['writer_a', 'writer_b', 'reader_a', 'reader_b']) {
    const runner = harness({ identity: { ...identity(), [name]: false } });
    assert.equal(await runner.run(), 3);
    assert.deepEqual(queries(runner), ['identity']);
    denied(runner, 'RELOCK_MAINTENANCE_FOUR_FUNCTIONS_REQUIRED');
  }
});

test('existing cleanup code uses four fixed autocommitted phases with bounded queries', async () => {
  const runner = harness({ counts: { writerA: 1, writerB: 1, readerA: 2, readerB: 2 } });
  assert.equal(await runner.run(), 0);
  assert.deepEqual(runner.stderr, []);
  assert.deepEqual(queries(runner), [
    'identity', 'writerCatalog', 'writerA', 'writerB', 'readerCatalog', 'readerA', 'readerB',
  ]);
  assert.deepEqual(runner.trace.filter(x => typeof x === 'object').map(x => x.timeout),
    [2500, 2500, 4500, 15000, 2500, 4500, 15000]);
  assert.equal(runner.trace.at(-1), 'end');
  assert.equal(runner.config.host, MAINTENANCE_IDENTITY.host);
  assert.equal(runner.config.user, MAINTENANCE_IDENTITY.role);
  assert.equal(runner.config.ssl.rejectUnauthorized, true);
  assert.equal(runner.config.ssl.servername, MAINTENANCE_IDENTITY.host);
  const result = JSON.parse(runner.stdout[0]);
  assert.equal(result.phaseAWindowCount, 1);
  assert.equal(result.readerPhaseBCleanedWindowCount, 2);
  assert.equal(result.connectedSessionTerminationProven, false);
  assert.equal(result.stage, 'JOB_COMPLETED');
  assert.equal(result.task183RelockEnabled, false);
  assert.equal(result.authorizationGranted, false);
  assert.equal(result.signingPermitted, false);
  assert.equal(result.dispatchPermitted, false);
  assert.equal(result.releaseDecision, 'NO_GO');
});

test('empty repeated cycles remain cleanup-only and do not invent one-shot authority', async () => {
  for (let cycle = 0; cycle < 2; cycle++) {
    const runner = harness();
    assert.equal(await runner.run(), 0);
    const result = JSON.parse(runner.stdout[0]);
    assert.equal(result.phaseAWindowCount, 0);
    assert.equal(result.phaseBCleanedWindowCount, 0);
    assert.equal(result.readerPhaseAWindowCount, 0);
    assert.equal(result.readerPhaseBCleanedWindowCount, 0);
    assert.equal(result.releaseDecision, 'NO_GO');
    assert.equal(result.connectedSessionTerminationProven, false);
  }
  // Actual DB replay/idempotence is established separately with real PostgreSQL.
});

test('writer A failure still attempts the reader pair but never writer B', async () => {
  const runner = harness({ failAt: 'writerA', rawError: 'password=PRIVATE_TEST_DATA' });
  assert.equal(await runner.run(), 3);
  assert.deepEqual(queries(runner), [
    'identity', 'writerCatalog', 'writerA', 'readerCatalog', 'readerA', 'readerB',
  ]);
  denied(runner, 'RELOCK_DATABASE_OR_CUSTODY_UNAVAILABLE');
  assert.ok(!runner.stderr.join('').includes('PRIVATE_TEST_DATA'));
});

test('writer B failure still attempts reader cleanup and cannot report success', async () => {
  const runner = harness({ failAt: 'writerB' });
  assert.equal(await runner.run(), 3);
  assert.deepEqual(queries(runner).slice(-3), ['readerCatalog', 'readerA', 'readerB']);
  denied(runner, 'RELOCK_DATABASE_OR_CUSTODY_UNAVAILABLE');
});

test('reader A failure never invokes its B phase', async () => {
  const runner = harness({ failAt: 'readerA' });
  assert.equal(await runner.run(), 3);
  assert.equal(queries(runner).at(-1), 'readerA');
  denied(runner, 'RELOCK_DATABASE_OR_CUSTODY_UNAVAILABLE');
});

test('malformed committed phase count and partial reader installation fail closed', async () => {
  const badCount = harness({ counts: { writerA: '1' } });
  assert.equal(await badCount.run(), 3);
  assert.ok(!queries(badCount).includes('writerB'));
  denied(badCount, 'RELOCK_WRITER_A_RESULT_NOT_BOUNDED_INTEGER');
  const partial = harness({ readerCatalog: { phase_a: true, phase_b: false } });
  assert.equal(await partial.run(), 3);
  denied(partial, 'RELOCK_READER_PARTIAL_INSTALL_DENIED');
  const vanished = harness({ readerCatalog: { phase_a: false, phase_b: false } });
  assert.equal(await vanished.run(), 3);
  denied(vanished, 'RELOCK_MAINTENANCE_FOUR_FUNCTIONS_REQUIRED');
});

test('credential and database error details are never part of public denial', async () => {
  const runner = harness();
  assert.equal(await runner.run({ readInputs: () => { throw new Error('RELOCK_fake_secret=HIDDEN'); } }), 3);
  denied(runner, 'RELOCK_DATABASE_OR_CUSTODY_UNAVAILABLE');
  assert.ok(!runner.stderr.join('').includes('HIDDEN'));
  assert.equal(safeMaintenanceFailureCode({ message: 'RELOCK_NATIVE_DATABASE_IDENTITY_INVALID' }),
    'RELOCK_DATABASE_OR_CUSTODY_UNAVAILABLE');
});

test('disconnect failure removes success and attempts socket close', async () => {
  const runner = harness({ failClose: true });
  assert.equal(await runner.run(), 3);
  denied(runner, 'RELOCK_CONNECTION_CLOSE_FAILED');
  assert.equal(runner.trace.at(-1), 'destroy');
});

test('asynchronous pg idle and close errors are redacted and suppress success', async () => {
  for (const options of [{ idleError: true }, { closeEventError: true }]) {
    const runner = harness(options);
    assert.equal(await runner.run(), 3);
    denied(runner, 'RELOCK_DATABASE_OR_CUSTODY_UNAVAILABLE');
    assert.ok(!runner.stderr.join('').includes('SECRET'));
    if (options.idleError) assert.deepEqual(queries(runner), []);
    assert.equal(runner.trace.at(-1), 'end');
  }
});

test('stalled disconnect is bounded and cannot emit a success receipt', async () => {
  const runner = harness({ stallClose: true });
  const start = Date.now();
  assert.equal(await runner.run(), 3);
  assert.ok(Date.now() - start < MAINTENANCE_BUDGET.disconnectTimeoutMs + 1500);
  denied(runner, 'RELOCK_CONNECTION_CLOSE_FAILED');
  assert.equal(runner.trace.at(-1), 'destroy');
});

test('PID1 private credential accepts DynamicUser ownership and rejects unsafe metadata', () => {
  const meta = { isFile: () => true, isSymbolicLink: () => false,
    uid: 61234, gid: 61234, mode: 0o400, nlink: 1, size: 512 };
  const policy = { privateInput: true, uid: 61234, gid: 61234, maxBytes: 8192 };
  assert.equal(validInputMetadata(meta, policy), true);
  assert.equal(validInputMetadata({ ...meta, uid: 0, gid: 0, mode: 0o600 }, policy), true);
  // systemd 255 projects host-encrypted credentials as readable root:root 0440.
  assert.equal(validInputMetadata({ ...meta, uid: 0, gid: 0, mode: 0o440 }, policy), true);
  assert.equal(validInputMetadata({ ...meta, uid: 61234, gid: 61234, mode: 0o440 }, policy), false);
  assert.equal(validInputMetadata({ ...meta, uid: 0, gid: 61234, mode: 0o440 }, policy), false);
  assert.equal(validInputMetadata({ ...meta, uid: 61234, gid: 0, mode: 0o440 }, policy), false);
  for (const change of [
    { uid: 1000 }, { gid: 1000 }, { mode: 0o644 }, { mode: 0o660 },
    { nlink: 2 }, { size: 0 }, { size: 8193 },
    { isFile: () => false }, { isSymbolicLink: () => true },
  ]) assert.equal(validInputMetadata({ ...meta, ...change }, policy), false);
  assert.equal(validInputMetadata({ ...meta, uid: 0, gid: 0, mode: 0o644 },
    { ...policy, privateInput: false }), true);
  assert.equal(validInputMetadata({ ...meta, mode: 0o644 },
    { ...policy, privateInput: false }), false);
});

test('candidate overrides bind one credential and cover the actual two-lane timeout', () => {
  const service = readFileSync(new URL('./maintenance-candidate/30-maintenance-executor.service.conf', import.meta.url), 'utf8');
  const timer = readFileSync(new URL('./maintenance-candidate/30-maintenance-executor.timer.conf', import.meta.url), 'utf8');
  assert.match(service, /^LoadCredentialEncrypted=\nLoadCredentialEncrypted=relock-executor-dsn:\/etc\/credstore\.encrypted\/gpt02-dev-relock-executor-dsn$/m);
  assert.match(service, /^Environment=GPT02_TASK183_RELOCK_REUSE_ENABLED=false$/m);
  assert.match(service, /^ExecStart=\nExecStart=\/usr\/bin\/node --jitless --no-experimental-fetch /m);
  assert.match(timer, /^ConditionPathExists=\nConditionPathExists=\/etc\/credstore\.encrypted\/gpt02-dev-relock-executor-dsn$/m);
  const timeoutMs = Number(service.match(/^TimeoutStartSec=(\d+)s$/m)?.[1]) * 1000;
  assert.equal(timeoutMs, MAINTENANCE_BUDGET.systemdStartTimeoutMs);
  const budget = MAINTENANCE_BUDGET;
  const total = budget.connectionTimeoutMs + 3 * budget.preflightQueryTimeoutMs +
    2 * budget.phaseAQueryTimeoutMs + 2 * budget.queryTimeoutMs + budget.disconnectTimeoutMs;
  assert.equal(total, 52500);
  assert.ok(timeoutMs >= total + 3000);
  assert.ok(!service.includes('ExecStartPre=') && !timer.includes('[Install]'));
});

test('real CLI argument denial does not read the live credential or load pg', () => {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL(
    './gpt02_relock_maintenance_executor.mjs', import.meta.url)), '--unknown'], {
    encoding: 'utf8', timeout: 3000, env: {},
  });
  assert.equal(child.status, 3);
  assert.equal(child.stdout, '');
  assert.equal(JSON.parse(child.stderr).reason, 'RELOCK_MAINTENANCE_ARGUMENTS_INVALID');
});
