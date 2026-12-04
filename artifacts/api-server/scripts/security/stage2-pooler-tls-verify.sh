#!/usr/bin/env bash
# Read-only TLS certificate/hostname verification for a Supabase PostgreSQL pooler.
# No credentials, database login, SQL query or mutation is performed.
set -euo pipefail
HOST="${1:-aws-1-ap-southeast-2.pooler.supabase.com}"
PORT="${2:-5432}"
CA_PATH="${3:-/etc/ssl/certs}"
echo "Checking TLS chain and expected hostname: ${HOST}:${PORT}"
timeout 15 openssl s_client -starttls postgres -connect "${HOST}:${PORT}" -servername "${HOST}" -verify_hostname "${HOST}" -verify_return_error -CApath "${CA_PATH}" </dev/null 2>&1 | tee /tmp/ei-stage2-tls-expected.log | grep -E 'subject=|issuer=|Verification:|Verify return code:'
grep -q 'Verify return code: 0 (ok)' /tmp/ei-stage2-tls-expected.log
echo "Checking negative hostname control (must fail)"
if timeout 15 openssl s_client -starttls postgres -connect "${HOST}:${PORT}" -servername "${HOST}" -verify_hostname "wrong.invalid" -verify_return_error -CApath "${CA_PATH}" </dev/null 2>&1 | tee /tmp/ei-stage2-tls-wrong-host.log | grep -q 'hostname mismatch'; then
  echo "TLS_HOSTNAME_NEGATIVE_CONTROL_PASS"
else
  echo "TLS_HOSTNAME_NEGATIVE_CONTROL_FAIL"
  exit 1
fi
echo "TLS_CA_AND_HOSTNAME_VERIFICATION_PASS"
