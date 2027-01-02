#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
p="$PWD/node_modules/@embedded-postgres/linux-x64/native"
node node_modules/@embedded-postgres/linux-x64/scripts/hydrate-symlinks.js
tmp=$(mktemp -d /tmp/ccr-native-XXXXXX)
chmod 700 "$tmp"
cleanup(){
  "$p/bin/pg_ctl" -D "$tmp/db" -m fast -w stop >/dev/null 2>&1 || true
  rm -rf -- "$tmp"
}
trap cleanup EXIT
export CCR_NATIVE_PROBE_ID="ccr_fixture_$(node -p "require('node:crypto').randomBytes(12).toString('hex')")"
export CCR_NATIVE_PASSWORD="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
export CCR_NATIVE_PORT="$(node -e "const s=require('node:net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
(umask 077; printf '%s\n' "$CCR_NATIVE_PASSWORD" > "$tmp/password")
"$p/bin/initdb" -D "$tmp/db" -U postgres -A scram-sha-256 --pwfile="$tmp/password" --no-locale -E UTF8 > "$tmp/init.log" 2>&1
rm -- "$tmp/password"
"$p/bin/pg_ctl" -D "$tmp/db" -l "$tmp/server.log" -o "-h 127.0.0.1 -k '' -p $CCR_NATIVE_PORT -c cluster_name=$CCR_NATIVE_PROBE_ID" -w start
"$p/bin/postgres" --version
node --test sport-native.test.mjs
