#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
STACK_DIR="$REPO_ROOT/deploy/ai-workers"
COMPOSE_FILE="$STACK_DIR/docker-compose.yml"
ENV_TEMPLATE="$STACK_DIR/.env.example"
ENV_FILE="${AI_WORKERS_ENV_FILE:-$STACK_DIR/.env}"

log() { printf '[ai-workers] %s\n' "$*"; }
fail() { printf '[ai-workers] ERROR: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || fail "Docker Engine is required. Install Docker, then rerun this same command."
command -v curl >/dev/null 2>&1 || fail "curl is required for bounded health checks."
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required (docker compose)."

if ! docker info >/dev/null 2>&1; then
  fail "Docker daemon is not reachable by the current user."
fi

[ -f "$COMPOSE_FILE" ] || fail "Missing $COMPOSE_FILE"
[ -f "$ENV_TEMPLATE" ] || fail "Missing $ENV_TEMPLATE"

if [ ! -f "$ENV_FILE" ]; then
  mkdir -p "$(dirname "$ENV_FILE")"
  cp "$ENV_TEMPLATE" "$ENV_FILE"
  log "Created protected environment file: $ENV_FILE"
fi
chmod 600 "$ENV_FILE"

random_hex() {
  local bytes="${1:-32}"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
    return
  fi
  od -An -N "$bytes" -tx1 /dev/urandom | tr -d ' \n'
}

env_value() {
  local key="$1"
  awk -v key="$key" '
    index($0, key "=") == 1 {
      value=substr($0, length(key)+2)
    }
    END { print value }
  ' "$ENV_FILE"
}

set_env_value() {
  local key="$1"
  local value="$2"
  local tmp
  tmp="$(mktemp)"
  awk -v key="$key" -v value="$value" '
    BEGIN { found=0 }
    index($0, key "=") == 1 {
      if (!found) print key "=" value
      found=1
      next
    }
    { print }
    END {
      if (!found) print key "=" value
    }
  ' "$ENV_FILE" > "$tmp"
  cat "$tmp" > "$ENV_FILE"
  rm -f "$tmp"
  chmod 600 "$ENV_FILE"
}

ensure_env_secret() {
  local key="$1"
  local bytes="${2:-32}"
  local current
  current="$(env_value "$key")"
  [ -n "$current" ] && return 0

  local value
  value="$(random_hex "$bytes")"
  set_env_value "$key" "$value"
  log "Generated $key"
}

ensure_env_secret TEMPORAL_POSTGRES_PASSWORD 32
ensure_env_secret N8N_POSTGRES_PASSWORD 32
ensure_env_secret N8N_ENCRYPTION_KEY 32
ensure_env_secret OPENHANDS_LOCAL_BACKEND_API_KEY 32
ensure_env_secret OPENCLAW_GATEWAY_TOKEN 32
ensure_env_secret AI_CORE_SCOPED_AGENT_TOKEN 32

scoped_agent_token="$(env_value AI_CORE_SCOPED_AGENT_TOKEN)"
temporal_coding_token="$(env_value AI_CORE_TEMPORAL_CODING_TOKEN)"
temporal_coding_enabled="$(env_value AI_WORKERS_ENABLE_TEMPORAL_CODING)"
temporal_coding_enabled="${temporal_coding_enabled:-false}"
ai_core_base_url="$(env_value AI_CORE_BASE_URL)"
ai_core_base_url="${ai_core_base_url:-https://aicore.cstlogistic.co.id/api}"
ai_core_agent_base_url="${ai_core_base_url%/}/ai/agent-runtime/v1"

if [ -n "$scoped_agent_token" ]; then
  if [ -z "$(env_value OPENHANDS_LLM_MODEL)" ]; then
    set_env_value OPENHANDS_LLM_MODEL "openai/ai-core-agent"
  fi
  if [ -z "$(env_value OPENHANDS_LLM_BASE_URL)" ]; then
    set_env_value OPENHANDS_LLM_BASE_URL "$ai_core_agent_base_url"
  fi
  if [ -z "$(env_value OPENHANDS_LLM_API_KEY)" ]; then
    set_env_value OPENHANDS_LLM_API_KEY "$scoped_agent_token"
  fi
  log "Configured OpenHands to use AI Core scoped agent runtime"
fi
compose() {
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

log "Validating Compose configuration"
compose config --quiet

log "Pulling pinned worker images"
compose pull --ignore-buildable

if [ "$temporal_coding_enabled" = "true" ]; then
  [ -n "$temporal_coding_token" ] || fail "AI_WORKERS_ENABLE_TEMPORAL_CODING=true requires AI_CORE_TEMPORAL_CODING_TOKEN"
  log "Building Temporal coding orchestrator image"
  compose build temporal-coding-worker
else
  log "Temporal coding orchestrator disabled; coding route defaults to GitHub"
fi

projects_path="$(env_value OPENHANDS_PROJECTS_PATH)"
projects_path="${projects_path:-/opt/ai-workers/projects}"
projects_uid="$(env_value OPENHANDS_PROJECTS_UID)"
projects_gid="$(env_value OPENHANDS_PROJECTS_GID)"
openhands_version="$(env_value OPENHANDS_VERSION)"
openhands_version="${openhands_version:-1.24.0}"
openhands_image="ghcr.io/openhands/agent-canvas:${openhands_version}"

image_identity="$(docker run --rm --entrypoint sh "$openhands_image" -lc 'printf "%s:%s" "$(id -u)" "$(id -g)"')"
image_uid="${image_identity%%:*}"
image_gid="${image_identity##*:}"

if [ -z "$projects_uid" ] || [ -z "$projects_gid" ]; then
  projects_uid="$image_uid"
  projects_gid="$image_gid"
  set_env_value OPENHANDS_PROJECTS_UID "$projects_uid"
  set_env_value OPENHANDS_PROJECTS_GID "$projects_gid"
  log "Detected OpenHands workspace identity UID/GID $projects_uid:$projects_gid"
elif [ "$projects_uid:$projects_gid" = "1000:1000" ] && [ "$image_identity" != "1000:1000" ]; then
  projects_uid="$image_uid"
  projects_gid="$image_gid"
  set_env_value OPENHANDS_PROJECTS_UID "$projects_uid"
  set_env_value OPENHANDS_PROJECTS_GID "$projects_gid"
  log "Migrated legacy OpenHands workspace identity to $projects_uid:$projects_gid"
fi

if [ ! -e "$projects_path" ]; then
  mkdir -p "$projects_path"
  chown "$projects_uid:$projects_gid" "$projects_path"
  chmod 770 "$projects_path"
  log "Created OpenHands workspace: $projects_path"
elif [ ! -d "$projects_path" ]; then
  fail "OPENHANDS_PROJECTS_PATH is not a directory: $projects_path"
elif [ -z "$(find "$projects_path" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
  current_owner="$(stat -c '%u:%g' "$projects_path")"
  if [ "$current_owner" != "$projects_uid:$projects_gid" ]; then
    chown "$projects_uid:$projects_gid" "$projects_path"
    chmod 770 "$projects_path"
    log "Repaired empty OpenHands workspace ownership"
  fi
fi

if ! compose run -T --rm --no-deps --entrypoint sh openhands -lc 'test -w /projects'; then
  fail "OpenHands cannot write $projects_path. Grant UID/GID $projects_uid:$projects_gid write access or change OPENHANDS_PROJECTS_PATH."
fi

log "Starting Temporal, n8n, and OpenHands"
compose up -d --remove-orphans \
  temporal-db temporal-admin-tools temporal temporal-create-namespace temporal-ui \
  n8n-db n8n openhands

log "Installing AI Core n8n external-work workflow"
n8n_ready=false
for _ in $(seq 1 30); do
  if compose exec -T n8n wget -q -O /dev/null http://127.0.0.1:5678/healthz >/dev/null 2>&1; then
    n8n_ready=true
    break
  fi
  sleep 2
done
if [ "$n8n_ready" != "true" ]; then
  fail "n8n did not become ready for external-work workflow installation"
fi
compose exec -T n8n n8n import:workflow --input=/opt/ai-core-n8n/ai-core-external-work.json >/dev/null
compose exec -T n8n n8n update:workflow --id=AIcoreExternalWork001 --active=true >/dev/null

if [ "$temporal_coding_enabled" = "true" ]; then
  log "Starting Temporal coding orchestrator"
  compose up -d temporal-coding-worker
fi

log "Preparing exclusive OpenClaw state handoff"
# Any previous Gateway/supervisor may still own the durable SQLite state.
# Stop work intake and registry heartbeat first, then let the Gateway use its
# configured grace period to release state ownership before any one-shot CLI
# container touches the shared volume.
compose stop openclaw-work-supervisor agent-registrar >/dev/null 2>&1 || true
compose stop openclaw >/dev/null 2>&1 || true

openclaw_initialized=false
openclaw_provider_mode=unconfigured
if compose run -T --rm --no-deps --entrypoint sh openclaw -lc \
  'test -s /home/node/.openclaw/openclaw.json' >/dev/null 2>&1; then
  openclaw_initialized=true
  openclaw_provider_mode=configured
fi

if [ -n "$scoped_agent_token" ]; then
  if [ "$openclaw_initialized" != "true" ]; then
    log "Running one-time OpenClaw onboarding for AI Core scoped provider"
    compose run -T --rm --no-deps --entrypoint node openclaw \
      dist/index.js onboard \
      --non-interactive \
      --accept-risk \
      --skip-health \
      --mode local \
      --auth-choice custom-api-key \
      --custom-base-url "$ai_core_agent_base_url" \
      --custom-model-id ai-core-agent \
      --custom-provider-id ai-core \
      --custom-compatibility openai \
      --secret-input-mode ref \
      --gateway-auth token \
      --gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN \
      --skip-channels \
      --no-install-daemon
  fi

  log "Configuring OpenClaw AI Core provider"
  ai_core_provider_json="$(printf '{"baseUrl":"%s","apiKey":"${CUSTOM_API_KEY}","api":"openai-completions","models":[{"id":"ai-core-agent","name":"AI Core Agent Runtime","input":["text"],"contextWindow":128000,"maxTokens":16384},{"id":"ai-core-agent-chat","name":"AI Core Agent Runtime Chat","input":["text"],"contextWindow":128000,"maxTokens":16384,"compat":{"supportsTools":false}}]}' "$ai_core_agent_base_url")"
  compose run -T --rm --no-deps --entrypoint node openclaw \
    dist/index.js config set models.providers.ai-core "$ai_core_provider_json" --strict-json --replace

  # Persist the scoped AI Core credential as a real OpenClaw auth profile.
  # The provider config still keeps an env reference as a compatibility fallback,
  # but normal agent turns use the profile so a transient provider failure cannot
  # quarantine the only available inline key.
  log "Persisting OpenClaw AI Core auth profile"
  compose run -T --rm --no-deps --entrypoint sh openclaw -lc \
    'printf "%s\\n" "$CUSTOM_API_KEY" | node dist/index.js models auth paste-api-key --provider ai-core --profile-id ai-core:scoped --agent main'
  # paste-api-key creates a durable static profile, but custom provider profiles
  # do not carry setup metadata that auth activate needs to rediscover the
  # endpoint/model. Pin the stored profile explicitly, then select the configured
  # model separately.
  compose run -T --rm --no-deps --entrypoint node openclaw \
    dist/index.js models auth order set --agent main --provider ai-core ai-core:scoped
  compose run -T --rm --no-deps --entrypoint node openclaw \
    dist/index.js models set ai-core/ai-core-agent
  openclaw_provider_mode=ai-core-scoped-profile
elif [ "$openclaw_initialized" != "true" ]; then
  openai_key="$(env_value OPENAI_API_KEY)"
  if [ -n "$openai_key" ]; then
    log "Running one-time OpenClaw non-interactive onboarding"
    compose run -T --rm --no-deps --entrypoint node openclaw \
      dist/index.js onboard \
      --non-interactive \
      --accept-risk \
      --skip-health \
      --mode local \
      --auth-choice openai-api-key \
      --secret-input-mode ref \
      --gateway-auth token \
      --gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN \
      --skip-channels \
      --no-install-daemon
    openclaw_provider_mode=configured
  else
    log "OPENAI_API_KEY not present; starting OpenClaw gateway in provider-unconfigured mode"
  fi
fi

log "Applying OpenClaw gateway policy"
openclaw_port="$(env_value OPENCLAW_PORT)"
openclaw_port="${openclaw_port:-18789}"
openclaw_policy="$(printf '[{"path":"gateway.mode","value":"local"},{"path":"gateway.bind","value":"lan"},{"path":"gateway.controlUi.allowedOrigins","value":["http://localhost:%s","http://127.0.0.1:%s","http://localhost:28789","http://127.0.0.1:28789"]},{"path":"gateway.http.endpoints.responses.enabled","value":true}]' "$openclaw_port" "$openclaw_port")"
compose run -T --rm --no-deps --entrypoint node openclaw \
  dist/index.js config set --batch-json "$openclaw_policy"

log "Starting OpenClaw and scoped external-agent workers"
compose up -d openclaw agent-registrar
if [ -n "$scoped_agent_token" ]; then
  compose up -d openclaw-work-supervisor openhands-work-supervisor n8n-work-supervisor
fi

log "Running bounded health checks"
AI_WORKERS_ENV_FILE="$ENV_FILE" bash "$SCRIPT_DIR/ai-workers-healthcheck.sh"

cat <<EOF

AI worker stack: READY

Loopback endpoints:
  Temporal UI : http://127.0.0.1:$(env_value TEMPORAL_UI_PORT)
  n8n         : http://127.0.0.1:$(env_value N8N_PORT)
  OpenHands   : http://127.0.0.1:$(env_value OPENHANDS_PORT)/canvas
  OpenClaw    : http://127.0.0.1:$(env_value OPENCLAW_PORT)

Environment: $ENV_FILE
Projects:    $projects_path
OpenClaw provider mode: $openclaw_provider_mode

No Docker socket, AI Core ADMIN_API_KEY, Supabase service key, or production
database credential is mounted into these agent containers by this stack.
EOF
