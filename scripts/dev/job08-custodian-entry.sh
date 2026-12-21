#!/bin/sh
# Fixed, reviewed launcher inside the disposable DEV supervisor container.
set -eu
umask 077
[ "$(id -u)" = 0 ] && [ "$(id -g)" = 0 ]
case "$(cat /proc/sys/kernel/yama/ptrace_scope)" in 1|2|3) ;; *) exit 2;; esac
case "${JOB08_SUPERVISOR_UID:-}" in ''|*[!0-9]*) exit 2;; esac
case "${JOB08_SUPERVISOR_GID:-}" in ''|*[!0-9]*) exit 2;; esac
[ "$JOB08_SUPERVISOR_UID" -gt 0 ] && [ "$JOB08_SUPERVISOR_GID" -gt 0 ]
[ "$(stat -c '%u:%a' /run/job08-private/witness.pem)" = "0:400" ]
exec 3</run/job08-private/witness.pem
export JOB08_SUPERVISOR_SIGNER_FD=3
# The reviewed supervisor closes FD 3 before creating any child process.
exec setpriv --reuid="$JOB08_SUPERVISOR_UID" --regid="$JOB08_SUPERVISOR_GID" --clear-groups --no-new-privs \
  --inh-caps=-all --ambient-caps=-all node /app/scripts/dev/job08-live-supervisor.mjs
