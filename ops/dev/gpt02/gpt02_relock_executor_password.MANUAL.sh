#!/usr/bin/env bash
# HUMAN TERMINAL ONLY. Never execute this launcher in agent tools or CI.
# Native psql owns both hidden prompts. This shell never reads a password.
set +x
set -euo pipefail

fail() { printf '%s\n' "$1" >&2; exit 2; }
[[ $# -eq 0 ]] || fail EXECUTOR_PASSWORD_NO_ARGUMENTS_ALLOWED
[[ -t 0 && -t 1 && -t 2 ]] || fail EXECUTOR_PASSWORD_HUMAN_TTY_REQUIRED
[[ ${EUID} -eq 0 ]] || fail EXECUTOR_PASSWORD_ROOT_TERMINAL_REQUIRED
[[ "$(hostname -s)" == srv1792369 ]] || fail EXECUTOR_PASSWORD_FIXED_DEV_HOST_REQUIRED
[[ -x /usr/bin/docker ]] || fail EXECUTOR_PASSWORD_DOCKER_UNAVAILABLE

gpt02_source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
gpt02_psql_source="${gpt02_source_dir}/gpt02_relock_executor_password.MANUAL.psql"
gpt02_public_ca=/etc/gpt02-dev/supabase-root-ca-2021.crt
gpt02_expected_sha=1c3bed07891ce58cf637b76751c31f59c49c825c328a5915973f7624898b6144
gpt02_image='postgres:17.6-alpine@sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94'

check_public_file() {
  local gpt02_file="$1" gpt02_dir gpt02_mode
  [[ -f "$gpt02_file" && ! -L "$gpt02_file" ]] || fail EXECUTOR_PASSWORD_PUBLIC_INPUT_INVALID
  [[ "$(stat -c '%u:%g:%a:%h' -- "$gpt02_file")" == 0:0:644:1 ]] || fail EXECUTOR_PASSWORD_PUBLIC_INPUT_METADATA_INVALID
  gpt02_dir="$(dirname -- "$gpt02_file")"
  while :; do
    [[ -d "$gpt02_dir" && ! -L "$gpt02_dir" ]] || fail EXECUTOR_PASSWORD_PUBLIC_PARENT_INVALID
    [[ "$(stat -c '%u' -- "$gpt02_dir")" == 0 ]] || fail EXECUTOR_PASSWORD_PUBLIC_PARENT_OWNER_INVALID
    gpt02_mode="$(stat -c '%a' -- "$gpt02_dir")"
    [[ "$gpt02_mode" =~ ^[0-7]{3,4}$ ]] || fail EXECUTOR_PASSWORD_PUBLIC_PARENT_MODE_INVALID
    (( (8#${gpt02_mode} & 0022) == 0 )) || fail EXECUTOR_PASSWORD_PUBLIC_PARENT_WRITABLE
    [[ "$gpt02_dir" == / ]] && break
    gpt02_dir="$(dirname -- "$gpt02_dir")"
  done
}
check_public_file "$gpt02_public_ca"
check_public_file "$gpt02_psql_source"
gpt02_actual_sha="$(sha256sum -- "$gpt02_psql_source")"
[[ "${gpt02_actual_sha%% *}" == "$gpt02_expected_sha" ]] || fail EXECUTOR_PASSWORD_REVIEWED_SOURCE_MISMATCH

# Exactly two public read-only mounts. No credential directory, secret key,
# pgpass file, password environment variable, target override or host home mount.
exec /usr/bin/docker --host unix:///var/run/docker.sock run --pull never --rm -it \
  --network host --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user 65534:65534 \
  --mount "type=bind,src=${gpt02_public_ca},dst=/run/gpt02-public-ca.crt,readonly" \
  --mount "type=bind,src=${gpt02_psql_source},dst=/run/gpt02-password.MANUAL.psql,readonly" \
  "$gpt02_image" \
  psql -X -W -q -n --set=ON_ERROR_STOP=1 --set=ON_ERROR_ROLLBACK=off --set=VERBOSITY=terse \
  --dbname='host=db.xssrfshdrtdfupgqwfdw.supabase.co port=5432 dbname=postgres user=postgres sslmode=verify-full sslrootcert=/run/gpt02-public-ca.crt connect_timeout=5 application_name=gpt02-human-executor-password-dev' \
  --file=/run/gpt02-password.MANUAL.psql
