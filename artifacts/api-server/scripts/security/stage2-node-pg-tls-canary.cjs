#!/usr/bin/env node
'use strict';
// Read-only PostgreSQL TLS canary. Pipe a trusted PEM CA bundle on stdin.
// Requires SUPABASE_DATABASE_URL_DEV and NODE_ENV=development.
// Prints no DSN, password, CA material, or query parameters.
const net = require('node:net');
const tls = require('node:tls');
const { Pool } = require('/app/artifacts/api-server/node_modules/.pnpm/node_modules/pg');

function wrongHostnameControl(host, port, ca) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(8000, () => finish({ rejected: false, reason: 'timeout' }));
    socket.once('connect', () => socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])));
    const onData = (chunk) => {
      if (chunk[0] !== 0x53) {
        finish({ rejected: false, reason: 'postgres_ssl_request_rejected' });
        return;
      }
      socket.removeListener('data', onData);
      const secure = tls.connect({
        socket,
        servername: 'wrong.invalid',
        ca,
        rejectUnauthorized: true,
      });
      secure.once('secureConnect', () => finish({ rejected: false, reason: 'unexpected_tls_success' }));
      secure.once('error', (error) => finish({
        rejected: error.code === 'ERR_TLS_CERT_ALTNAME_INVALID',
        code: error.code || null,
      }));
    };
    socket.on('data', onData);
    socket.once('error', (error) => finish({ rejected: false, code: error.code || null }));
  });
}

(async () => {
  if (process.env.NODE_ENV !== 'development') throw new Error('DEV_ENV_REQUIRED');
  const connectionString = process.env.SUPABASE_DATABASE_URL_DEV;
  if (!connectionString) throw new Error('DEV_DATABASE_URL_MISSING');
  const parsed = new URL(connectionString);
  if (!parsed.username.includes('xssrfshdrtdfupgqwfdw')) throw new Error('CST_DEV_ROLE_SCOPE_MISMATCH');
  let ca = '';
  for await (const chunk of process.stdin) ca += chunk.toString();
  if (!ca.includes('BEGIN CERTIFICATE')) throw new Error('CA_PEM_REQUIRED');

  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: true, ca },
    connectionTimeoutMillis: 8000,
    max: 1,
  });
  let queryPass = false;
  try {
    const result = await pool.query('SELECT 1 AS ok');
    queryPass = result.rows.length === 1 && result.rows[0].ok === 1;
  } finally {
    await pool.end();
  }
  const negative = await wrongHostnameControl(parsed.hostname, Number(parsed.port || 5432), ca);
  const result = {
    test: 'NODE_PG_TLS_CA_AND_HOSTNAME_CANARY',
    environment: 'CST_DEV',
    pgVersion: require('/app/artifacts/api-server/node_modules/.pnpm/node_modules/pg/package.json').version,
    caBytes: Buffer.byteLength(ca),
    positiveReadOnlyQuery: queryPass,
    wrongHostnameRejected: negative.rejected,
    negativeErrorCode: negative.code || null,
    credentialsPrinted: false,
    databaseWrites: false,
  };
  console.log(JSON.stringify(result));
  if (!queryPass || !negative.rejected) process.exitCode = 1;
})().catch((error) => {
  console.log(JSON.stringify({
    test: 'NODE_PG_TLS_CA_AND_HOSTNAME_CANARY',
    passed: false,
    errorCode: error.code || null,
    error: String(error.message || error).slice(0, 160),
    credentialsPrinted: false,
  }));
  process.exitCode = 1;
});
