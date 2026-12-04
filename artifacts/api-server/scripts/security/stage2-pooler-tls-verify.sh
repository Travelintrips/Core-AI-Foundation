#!/usr/bin/env bash
# Read-only TLS certificate/hostname verification for a Supabase PostgreSQL pooler.
# No credentials, database login, SQL query or mutation is performed.
set -euo pipefail
HOST="${1:-aws-1-ap-southeast-2.pooler.supabase.com}"
PORT="${2:-5432}"
CA_PATH="${3:-/etc/ssl/certs}"
echo "Checking TLS chain and expected hostname: ${HOST}:${PORT}"
timeout 15 openssl s_client -starttls postgres -connect "${HOST}:${PORT}" -servername "${HOST}" -verify_hostname "${HOST}" -verify_return_error -CApath "${CA_PATH}" </dev/null > /tmp/ei-stage2-tls-expected.log 2>&1
grep -E 'subject=|issuer=|Verification:|Verify return code:' /tmp/ei-stage2-tls-expected.log
grep -q 'Verify return code: 0 (ok)' /tmp/ei-stage2-tls-expected.log
echo "Checking negative hostname control (must fail)"
set +e
timeout 15 openssl s_client -starttls postgres -connect "${HOST}:${PORT}" -servername "${HOST}" -verify_hostname "wrong.invalid" -verify_return_error -CApath "${CA_PATH}" </dev/null > /tmp/ei-stage2-tls-wrong-host.log 2>&1
STATUS=$?
set -e
grep -E 'Verification error:|Verify return code:' /tmp/ei-stage2-tls-wrong-host.log || true
if grep -q 'hostname mismatch' /tmp/ei-stage2-tls-wrong-host.log; then echo "TLS_HOSTNAME_NEGATIVE_CONTROL_PASS"; else echo "TLS_HOSTNAME_NEGATIVE_CONTROL_FAIL status=$STATUS"; exit 1; fi
echo "TLS_CA_AND_HOSTNAME_VERIFICATION_PASS"
