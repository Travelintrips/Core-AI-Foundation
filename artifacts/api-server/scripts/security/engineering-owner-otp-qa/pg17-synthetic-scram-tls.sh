#!/usr/bin/env bash
# Issue1947: actual SCRAM+TLS against an isolated, disposable PostgreSQL17.
# All values are synthetic. No real user account, Supabase or VPS connection.
set -euo pipefail
if [[ "$(printenv GITHUB_ACTIONS || true)" != "true" ]]; then
  echo "PG17_SYNTHETIC_SCRAM_TLS_QA_REQUIRES_ISOLATED_CI"
  exit 2
fi
docker info >/dev/null
command -v openssl >/dev/null
directory="$(mktemp -d)"
container="cst-issue1947-synthetic-scram-tls-pg17"
clean() {
  docker rm -fv "$container" >/dev/null 2>&1 || true
  sudo rm -rf -- "$directory"
}
trap clean EXIT
role="engineering_owner_otp_dev_login"
# NOT A REAL PASSWORD: only in this disposable network-none test.
synthetic_password="CST-DEV-QA-SYNTHETIC-OTP-NEVER-PROVISION"

openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 \
  -keyout "$directory/server.key" -out "$directory/server.crt" \
  -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost" \
  >/dev/null 2>&1
# mktemp creates a runner-owned mode-0700 parent. The container's
# postgres UID 999 must own and traverse that parent to read TLS material.
sudo chown 999:999 "$directory" "$directory/server.key" "$directory/server.crt"
sudo chmod 700 "$directory"
sudo chmod 600 "$directory/server.key"
sudo chmod 644 "$directory/server.crt"

# Keep a stopped container available for bounded startup diagnostics;
# the EXIT trap removes it even if PostgreSQL cannot start.
docker run --detach --network none --name "$container" \
  --env POSTGRES_HOST_AUTH_METHOD=trust \
  --volume "$directory:/certs:ro" \
  postgres:17 -c ssl=on -c ssl_cert_file=/certs/server.crt \
  -c ssl_key_file=/certs/server.key >/dev/null

for attempt in $(seq 1 30); do
  if docker exec "$container" pg_isready -h 127.0.0.1 -p 5432 -q -U postgres -d postgres 2>/dev/null; then
    break
  fi
  if [[ "$(docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null || true)" == "false" ]]; then
    echo "PG17_SYNTHETIC_POSTGRES_START_FAILED"
    docker logs --tail 24 "$container" 2>&1 | sed -E 's/(password|secret)=[^[:space:]]+/\1=[redacted]/Ig'
    exit 1
  fi
  sleep 2
done
docker exec "$container" pg_isready -h 127.0.0.1 -p 5432 -U postgres -d postgres >/dev/null

# Privileged setup only inside the disposable, network-none container.
docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres \
  >/dev/null <<'SQL'
SET password_encryption='scram-sha-256';
CREATE ROLE engineering_owner_otp_dev_login LOGIN NOINHERIT NOSUPERUSER
  NOCREATEDB NOCREATEROLE NOBYPASSRLS
  CONNECTION LIMIT 1 PASSWORD 'CST-DEV-QA-SYNTHETIC-OTP-NEVER-PROVISION';
SQL

# Require hostssl/SCRAM for the restricted role, reject unencrypted traffic.
docker exec "$container" sh -ec '
  file="$(psql -X -A -t -U postgres -d postgres -c "SHOW hba_file")"
  cp "$file" "$file.cst-qa-original"
  {
    printf "%s\n" \
      "hostssl postgres engineering_owner_otp_dev_login 127.0.0.1/32 scram-sha-256" \
      "hostnossl postgres engineering_owner_otp_dev_login 127.0.0.1/32 reject"
    cat "$file.cst-qa-original"
  } > "$file.cst-qa-new"
  mv "$file.cst-qa-new" "$file"
  chmod 600 "$file"
  chown postgres:postgres "$file"
'
docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -c "SELECT pg_reload_conf()" >/dev/null

config="$(docker exec "$container" psql -X -v ON_ERROR_STOP=1 -A -t \
  -U postgres -d postgres -c "
  SELECT CASE WHEN
     EXISTS (SELECT 1 FROM pg_hba_file_rules WHERE type='hostssl'
       AND auth_method='scram-sha-256'
       AND 'engineering_owner_otp_dev_login'=ANY(user_name) AND error IS NULL)
     AND EXISTS (SELECT 1 FROM pg_authid WHERE rolname='engineering_owner_otp_dev_login'
       AND rolpassword LIKE 'SCRAM-SHA-256$%')
     THEN 'PG17_SYNTHETIC_AUTH_CONFIG_PASS' ELSE 'FAIL' END")"
test "$config" = "PG17_SYNTHETIC_AUTH_CONFIG_PASS"

# hostaddr routes only to loopback; host=localhost is matched to cert DNS SAN.
dsn="host=localhost hostaddr=127.0.0.1 port=5432 dbname=postgres user=$role"
answer="$(docker exec \
  -e PGPASSWORD="$synthetic_password" \
  -e PGSSLMODE=verify-full -e PGSSLROOTCERT=/certs/server.crt \
  "$container" psql -X -w -A -t -v ON_ERROR_STOP=1 \
  -d "$dsn" -c "
   BEGIN READ ONLY;
   SELECT CASE WHEN current_database()='postgres'
     AND current_user='engineering_owner_otp_dev_login'
     AND session_user='engineering_owner_otp_dev_login'
     AND EXISTS (SELECT 1 FROM pg_stat_ssl
       WHERE pid=pg_backend_pid() AND ssl=true AND version IN ('TLSv1.3','TLSv1.2'))
   THEN 'PG17_SYNTHETIC_SCRAM_TLS_ROLE_PASS' ELSE 'FAIL' END;
   ROLLBACK;")"
grep -qx "PG17_SYNTHETIC_SCRAM_TLS_ROLE_PASS" <<< "$answer"

# Negative tests must fail for the EXPECTED reason, not just any exit code.
expect_denial() {
  local label="$1"
  local expected="$2"
  shift 2
  local error=""
  if error="$("$@" 2>&1)"; then
    printf 'PG17_SYNTHETIC_%s_UNEXPECTEDLY_ACCEPTED\n' "$label"
    exit 1
  fi
  if ! grep -Eqi "$expected" <<< "$error"; then
    printf 'PG17_SYNTHETIC_%s_UNEXPECTED_FAILURE_REASON\n' "$label"
    exit 1
  fi
}

expect_denial WRONG_PASSWORD "password authentication failed for user" \
  docker exec -e PGPASSWORD=INCORRECT_SYNTHETIC \
    -e PGSSLMODE=verify-full -e PGSSLROOTCERT=/certs/server.crt \
    -e PGCONNECT_TIMEOUT=4 \
    "$container" psql -X -w -A -t -d "$dsn" -c "SELECT 1"

expect_denial NON_TLS "pg_hba.conf rejects connection.*no encryption" \
  docker exec -e PGPASSWORD="$synthetic_password" -e PGSSLMODE=disable \
    -e PGCONNECT_TIMEOUT=4 \
    "$container" psql -X -w -A -t -d "$dsn" -c "SELECT 1"

wrong_host="host=wrong.example.invalid hostaddr=127.0.0.1 port=5432 dbname=postgres user=$role"
expect_denial WRONG_HOSTNAME "certificate.*does not match host name" \
  docker exec -e PGPASSWORD="$synthetic_password" \
    -e PGSSLMODE=verify-full -e PGSSLROOTCERT=/certs/server.crt \
    -e PGCONNECT_TIMEOUT=4 \
    "$container" psql -X -w -A -t -d "$wrong_host" -c "SELECT 1"

# Prove the backend remains up and the restricted role still authenticates
# with hostname-verified TLS after all deliberately rejected attempts.
final="$(docker exec -e PGPASSWORD="$synthetic_password" \
  -e PGSSLMODE=verify-full -e PGSSLROOTCERT=/certs/server.crt \
  -e PGCONNECT_TIMEOUT=4 \
  "$container" psql -X -w -A -t -v ON_ERROR_STOP=1 -d "$dsn" -c "
    SELECT CASE WHEN current_user='engineering_owner_otp_dev_login'
      AND session_user='engineering_owner_otp_dev_login'
      AND EXISTS (SELECT 1 FROM pg_stat_ssl
        WHERE pid=pg_backend_pid() AND ssl)
    THEN 'PG17_SYNTHETIC_FINAL_SESSION_PASS' ELSE 'FAIL' END;")"
test "$final" = "PG17_SYNTHETIC_FINAL_SESSION_PASS"

echo "PG17_SYNTHETIC_SCRAM_TLS_ROLE_PASS"
echo "PG17_SYNTHETIC_WRONG_PASSWORD_DENIED_PASS"
echo "PG17_SYNTHETIC_NON_TLS_DENIED_PASS"
echo "PG17_SYNTHETIC_WRONG_HOSTNAME_DENIED_PASS"
echo "PG17_SYNTHETIC_FINAL_SESSION_PASS"
echo "NO_SUPABASE_NO_REAL_CREDENTIALS_NO_DEPLOY_NO_PROD"
