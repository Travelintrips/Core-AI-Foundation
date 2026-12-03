#!/usr/bin/env node
// CST-DEV maintenance only. Reuses the existing committed two-phase cleanup.
// No credential provisioning, signer, grant issuer, Task183 or dispatch path.
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanupEvidence, RELOCK_TERMINATION_BUDGET, runCleanupPhases,
} from './gpt02_issue159_relock_catalog_supervisor.mjs';

const require = createRequire(import.meta.url);
export const MAINTENANCE_IDENTITY = Object.freeze({
  role: 'dev_gpt02_relock_executor',
  host: 'db.xssrfshdrtdfupgqwfdw.supabase.co',
  projectRef: 'xssrfshdrtdfupgqwfdw',
  database: 'postgres',
  port: 5432,
  credentialName: 'relock-executor-dsn',
  credentialDirectory: '/run/credentials/gpt02-issue159-relock-catalog-auditor.service',
  caFile: '/etc/gpt02-dev/supabase-root-ca-2021.crt',
});
export const MAINTENANCE_BUDGET = Object.freeze({
  ...RELOCK_TERMINATION_BUDGET,
  disconnectTimeoutMs: 2000,
  systemdStartTimeoutMs: 60000,
});
const CREDENTIAL_FIELDS = [
  'database', 'host', 'password', 'port', 'projectRef', 'sslMode', 'user',
];
const SAFE_FAILURES = new Set([
  'RELOCK_MAINTENANCE_ARGUMENTS_INVALID',
  'RELOCK_EXPLICIT_DEV_MODE_REQUIRED',
  'RELOCK_MAINTENANCE_TASK183_NOT_ALLOWED',
  'RELOCK_SYSTEMD_CREDENTIALS_REQUIRED',
  'RELOCK_MAINTENANCE_CREDENTIAL_UNAVAILABLE',
  'RELOCK_MAINTENANCE_CA_UNAVAILABLE',
  'RELOCK_CREDENTIAL_SHAPE_INVALID',
  'RELOCK_CREDENTIAL_FIELDS_INVALID',
  'RELOCK_IDENTITY_OR_TLS_PIN_INVALID',
  'RELOCK_NATIVE_DATABASE_IDENTITY_INVALID',
  'RELOCK_MAINTENANCE_ROLE_ATTRIBUTES_INVALID',
  'RELOCK_MAINTENANCE_FOUR_FUNCTIONS_REQUIRED',
  'RELOCK_CONNECTION_CLOSE_FAILED',
  'RELOCK_PHASE_FUNCTIONS_NOT_INSTALLED',
  'RELOCK_READER_CATALOG_UNKNOWN',
  'RELOCK_READER_PARTIAL_INSTALL_DENIED',
  'RELOCK_SCOPED_ROLE_EXISTS_WITHOUT_CLEANUP',
  'RELOCK_WRITER_A_RESULT_NOT_BOUNDED_INTEGER',
  'RELOCK_WRITER_B_RESULT_NOT_BOUNDED_INTEGER',
  'RELOCK_READER_A_RESULT_NOT_BOUNDED_INTEGER',
  'RELOCK_READER_B_RESULT_NOT_BOUNDED_INTEGER',
]);

export function safeMaintenanceFailureCode(error) {
  return error instanceof Error && SAFE_FAILURES.has(error.message)
    ? error.message : 'RELOCK_DATABASE_OR_CUSTODY_UNAVAILABLE';
}

export function validateMaintenanceCredentials(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('RELOCK_CREDENTIAL_SHAPE_INVALID');
  }
  const keys = Object.keys(value).sort();
  if (keys.length !== CREDENTIAL_FIELDS.length ||
      keys.some((key, index) => key !== CREDENTIAL_FIELDS[index])) {
    throw new Error('RELOCK_CREDENTIAL_FIELDS_INVALID');
  }
  const pin = MAINTENANCE_IDENTITY;
  if (value.host !== pin.host || value.projectRef !== pin.projectRef ||
      value.database !== pin.database || value.port !== pin.port ||
      value.user !== pin.role || value.sslMode !== 'verify-full' ||
      typeof value.password !== 'string' || value.password.length < 45 ||
      value.password.length > 256 || /[\u0000\r\n]/.test(value.password)) {
    throw new Error('RELOCK_IDENTITY_OR_TLS_PIN_INVALID');
  }
  return true;
}

function verifyEnvironment(argv, env) {
  if (!Array.isArray(argv) || argv.length !== 0) {
    throw new Error('RELOCK_MAINTENANCE_ARGUMENTS_INVALID');
  }
  if (env.APP_ENV !== 'development' ||
      (env.NODE_ENV !== undefined && env.NODE_ENV !== 'development')) {
    throw new Error('RELOCK_EXPLICIT_DEV_MODE_REQUIRED');
  }
  if (env.GPT02_TASK183_RELOCK_REUSE_ENABLED !== undefined &&
      env.GPT02_TASK183_RELOCK_REUSE_ENABLED !== 'false') {
    throw new Error('RELOCK_MAINTENANCE_TASK183_NOT_ALLOWED');
  }
  if (env.CREDENTIALS_DIRECTORY !== MAINTENANCE_IDENTITY.credentialDirectory) {
    throw new Error('RELOCK_SYSTEMD_CREDENTIALS_REQUIRED');
  }
}

function safeParentDirectories(file, allowServiceOwner) {
  let directory = dirname(file);
  const uid = process.geteuid();
  for (;;) {
    const meta = lstatSync(directory);
    if (!meta.isDirectory() || meta.isSymbolicLink() ||
        (meta.uid !== 0 && !(allowServiceOwner && meta.uid === uid)) ||
        (meta.mode & 0o022) !== 0) {
      throw new Error('UNSAFE_PUBLIC_INPUT_DIRECTORY');
    }
    if (directory === '/') return;
    directory = dirname(directory);
  }
}

// PID1 credentials can be owned by the DynamicUser. Requiring root ownership
// here would reject systemd's legitimate projection. No external path option.
export function validInputMetadata(meta, { privateInput, uid, gid, maxBytes }) {
  return !!meta && meta.isFile() && !meta.isSymbolicLink() &&
    (meta.uid === 0 || (privateInput && meta.uid === uid)) &&
    (meta.gid === 0 || (privateInput && meta.gid === gid)) &&
    meta.nlink === 1 && Number.isSafeInteger(meta.size) &&
    meta.size > 0 && meta.size <= maxBytes &&
    (privateInput ? ([0o400, 0o600].includes(meta.mode & 0o777) ||
      ((meta.mode & 0o777) === 0o440 && meta.uid === 0 && meta.gid === 0)) :
      (meta.mode & 0o777) === 0o644);
}

function boundedProtectedRead(file, privateInput, maxBytes) {
  safeParentDirectories(file, privateInput);
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd);
    if (!validInputMetadata(before, {
      privateInput, uid: process.geteuid(), gid: process.getegid(), maxBytes,
    })) throw new Error('UNSAFE_PUBLIC_INPUT_FILE');
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (;;) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
      if (length > maxBytes) throw new Error('INPUT_FILE_TOO_LARGE');
    }
    const after = fstatSync(fd);
    const named = lstatSync(file);
    const fields = ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeMs', 'ctimeMs'];
    if (length !== before.size || fields.some(key => before[key] !== after[key]) ||
        named.isSymbolicLink() || named.dev !== before.dev || named.ino !== before.ino) {
      throw new Error('INPUT_FILE_CHANGED');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readSystemdInputs() {
  let credential;
  try {
    credential = JSON.parse(boundedProtectedRead(
      MAINTENANCE_IDENTITY.credentialDirectory + '/' + MAINTENANCE_IDENTITY.credentialName,
      true, 8192,
    ));
  } catch {
    throw new Error('RELOCK_MAINTENANCE_CREDENTIAL_UNAVAILABLE');
  }
  let ca;
  try {
    ca = boundedProtectedRead(MAINTENANCE_IDENTITY.caFile, false, 16384);
    if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error('INVALID_CA');
  } catch {
    throw new Error('RELOCK_MAINTENANCE_CA_UNAVAILABLE');
  }
  return { credential, ca };
}

function createNativeClient(config) {
  const { Client } = require('/opt/gpt02-reader-runtime/node_modules/pg');
  return new Client(config);
}

// No role switching or arbitrary SQL is accepted. These catalog reads contain
// no password verifier and ensure this session owns only the reviewed identity.
const IDENTITY_SQL = `SELECT session_user::text AS actor,
  current_user::text AS effective_actor, current_database()::text AS database,
  r.rolcanlogin, r.rolconnlimit, r.rolinherit, r.rolsuper, r.rolcreatedb,
  r.rolcreaterole, r.rolreplication, r.rolbypassrls,
  NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid) AS no_memberships,
  pg_catalog.has_function_privilege(session_user,
    pg_catalog.to_regprocedure('gpt02_relock_audit.relock_expired_phase_a()'),'EXECUTE') AS writer_a,
  pg_catalog.has_function_privilege(session_user,
    pg_catalog.to_regprocedure('gpt02_relock_audit.relock_expired_phase_b()'),'EXECUTE') AS writer_b,
  pg_catalog.has_function_privilege(session_user,
    pg_catalog.to_regprocedure('gpt02_relock_audit.relock_reader_phase_a()'),'EXECUTE') AS reader_a,
  pg_catalog.has_function_privilege(session_user,
    pg_catalog.to_regprocedure('gpt02_relock_audit.relock_reader_phase_b()'),'EXECUTE') AS reader_b
  FROM pg_catalog.pg_roles r WHERE r.rolname=session_user`;

function verifyNativeIdentity(result) {
  const row = result?.rows?.[0];
  if (result?.rows?.length !== 1 || row.actor !== MAINTENANCE_IDENTITY.role ||
      row.effective_actor !== MAINTENANCE_IDENTITY.role || row.database !== 'postgres') {
    throw new Error('RELOCK_NATIVE_DATABASE_IDENTITY_INVALID');
  }
  if (row.rolcanlogin !== true || row.rolconnlimit !== 1 || row.no_memberships !== true ||
      ['rolinherit', 'rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls']
        .some(key => row[key] !== false)) {
    throw new Error('RELOCK_MAINTENANCE_ROLE_ATTRIBUTES_INVALID');
  }
  if (['writer_a', 'writer_b', 'reader_a', 'reader_b'].some(key => row[key] !== true)) {
    throw new Error('RELOCK_MAINTENANCE_FOUR_FUNCTIONS_REQUIRED');
  }
}

async function closeWithinBudget(client) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => client.end()),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('CLOSE_TIMEOUT')),
          MAINTENANCE_BUDGET.disconnectTimeoutMs);
      }),
    ]);
    return true;
  } catch {
    // node-postgres owns this socket. Stop a stalled close without issuing any
    // further SQL; the systemd overall deadline remains the final process cap.
    try { client.connection?.stream?.destroy(); } catch { /* redacted */ }
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Dependency injection is for isolated tests only. CLI supports no arguments,
// target overrides, alternate roles, credential loaders or secret generation.
export async function runMaintenanceExecutor({
  argv = [], env = process.env,
  readInputs = readSystemdInputs, createClient = createNativeClient,
  output = { stdout: text => process.stdout.write(text), stderr: text => process.stderr.write(text) },
} = {}) {
  let client;
  let evidence;
  let failure;
  let asynchronousFailure;
  try {
    verifyEnvironment(argv, env);
    const { credential, ca } = readInputs();
    validateMaintenanceCredentials(credential);
    client = createClient({
      host: MAINTENANCE_IDENTITY.host, port: 5432, database: 'postgres',
      user: MAINTENANCE_IDENTITY.role, password: credential.password,
      ssl: { ca, rejectUnauthorized: true, servername: MAINTENANCE_IDENTITY.host },
      application_name: 'gpt02-issue159-maintenance-relock-dev',
      connectionTimeoutMillis: MAINTENANCE_BUDGET.connectionTimeoutMs,
      query_timeout: MAINTENANCE_BUDGET.preflightQueryTimeoutMs,
      statement_timeout: MAINTENANCE_BUDGET.statementTimeoutMs,
    });
    // Client emits connection failures outside query promises, including idle
    // and close errors. Never leave EventEmitter's raw-error default in place.
    // Retain the handler until process exit so a late socket event is redacted.
    client.on('error', error => {
      asynchronousFailure = safeMaintenanceFailureCode(error);
    });
    const rejectAsynchronousFailure = () => {
      if (asynchronousFailure) throw new Error(asynchronousFailure);
    };
    const scopedClient = {
      async query(statement) {
        rejectAsynchronousFailure();
        const reply = await client.query(statement);
        rejectAsynchronousFailure();
        return reply;
      },
    };
    await client.connect();
    rejectAsynchronousFailure();
    verifyNativeIdentity(await scopedClient.query(IDENTITY_SQL));
    const { readerInstalled, writerCounts, readerCounts } = await runCleanupPhases(scopedClient);
    if (readerInstalled !== true || !readerCounts) {
      throw new Error('RELOCK_MAINTENANCE_FOUR_FUNCTIONS_REQUIRED');
    }
    evidence = {
      ...cleanupEvidence(writerCounts.phaseAWindowCount, writerCounts.phaseBCleanedWindowCount),
      stage: 'JOB_COMPLETED', maintenanceOnly: true,
      readerLaneInstalled: true,
      readerPhaseAWindowCount: readerCounts.phaseAWindowCount,
      readerPhaseBCleanedWindowCount: readerCounts.phaseBCleanedWindowCount,
      task183RelockEnabled: false,
    };
  } catch (error) {
    failure = safeMaintenanceFailureCode(error);
  } finally {
    if (client && !(await closeWithinBudget(client)) && !failure) {
      failure = 'RELOCK_CONNECTION_CLOSE_FAILED';
    }
    if (asynchronousFailure && !failure) failure = asynchronousFailure;
  }
  if (failure) {
    output.stderr(JSON.stringify({
      environment: 'DEV', stage: 'FAILED', maintenanceOnly: true,
      independentSupervisor: true, authorizationGranted: false,
      signingPermitted: false, dispatchPermitted: false, releaseDecision: 'NO_GO',
      reason: failure,
    }) + '\n');
    return 3;
  }
  output.stdout(JSON.stringify(evidence) + '\n');
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runMaintenanceExecutor({ argv: process.argv.slice(2) });
}
