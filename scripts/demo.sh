#!/usr/bin/env bash
# One-click demo script (task 44)
#
# Usage:
#   bash scripts/demo.sh --mode=local     # no docker, local npm + mock Ollama
#   bash scripts/demo.sh --mode=docker    # docker compose up + wait healthy
#   bash scripts/demo.sh --mode=stop      # stop mock Ollama + leftover dev procs
#
# Behaviour:
#   - local mode: background mock_ollama (scripts/mock_ollama.ts) -> npm install
#     -> npm run dev -> wait /health 200 -> print browser hint + 30s demo path
#   - docker mode: docker compose up --build -> wait backend healthy -> browser hint
#   - stop mode: kill mock_ollama (PID in /tmp/cf-demo-mock.pid) + dev procs
#
# Design boundary:
#   - No real Ollama / external API; mock Ollama is enough to walk SPA generate path
#   - Does not modify task.json / fixtures/ business data
#   - Failures distinguished by ExitCode: missing docker (10) / node (11) /
#     port-in-use (12) / health wait timeout (13)

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

MODE="local"
DOCKER=false
LOG_DIR="$PROJECT_ROOT/logs"
MOCK_PID_FILE="/tmp/cf-demo-mock.pid"
MOCK_PORT="${MOCK_OLLAMA_PORT:-11434}"

usage() {
  cat <<EOF
Usage: bash scripts/demo.sh [--mode=local|docker|stop]

  --mode=local   No docker: local npm run dev + mock Ollama (default)
  --mode=docker  docker compose up + wait healthy
  --mode=stop    Stop mock Ollama + leftover dev processes

EOF
  exit 0
}

for arg in "$@"; do
  case "$arg" in
    --mode=local) MODE="local" ;;
    --mode=docker) MODE="docker"; DOCKER=true ;;
    --mode=stop) MODE="stop" ;;
    --help|-h) usage ;;
    *) echo "[demo] unknown arg: $arg"; usage ;;
  esac
done

mkdir -p "$LOG_DIR"

say() { printf '\033[36m[demo]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[demo]\033[0m %s\n' "$*" >&2; }
err() { printf '\033[31m[demo]\033[0m %s\n' "$*" >&2; }

wait_health() {
  local url="$1" timeout="${2:-60}" elapsed=0
  while (( elapsed < timeout )); do
    if curl -sf "$url" >/dev/null 2>&1; then
      say "OK $url healthy (after ${elapsed}s)"
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  return 1
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    err "missing command: $1"
    return 1
  fi
}

stop_local() {
  say "stopping mock Ollama + leftover processes"
  if [[ -f "$MOCK_PID_FILE" ]]; then
    local pid
    pid="$(cat "$MOCK_PID_FILE" || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      say "OK mock Ollama (pid=$pid) stopped"
    fi
    rm -f "$MOCK_PID_FILE"
  fi
  pkill -f "tsx watch src/backend/server.ts" 2>/dev/null || true
  pkill -f "vite" 2>/dev/null || true
  pkill -f "scripts/mock_ollama.ts" 2>/dev/null || true
  say "OK local processes cleaned"
}

if [[ "$MODE" == "stop" ]]; then
  stop_local
  exit 0
fi

say "mode=$MODE project=$PROJECT_ROOT"

require_cmd node || exit 11
NODE_MAJOR="$(node -v | sed -E 's/v([0-9]+).*/\1/')"
if (( NODE_MAJOR < 20 )); then
  err "need Node.js >= 20, current=$(node -v)"
  exit 11
fi

if [[ ! -d node_modules ]]; then
  say "first run: npm install"
  npm install >>"$LOG_DIR/demo-install.log" 2>&1 || { err "npm install failed, see $LOG_DIR/demo-install.log"; exit 13; }
fi

if [[ "$DOCKER" == "true" ]]; then
  require_cmd docker || exit 10
  say "starting docker compose (first build 3-5 min)"
  docker compose up --build -d >>"$LOG_DIR/demo-docker.log" 2>&1 || { err "docker compose up failed, see $LOG_DIR/demo-docker.log"; exit 13; }
  say "waiting backend health (max 120s)"
  wait_health "http://localhost:3000/health" 120 || { err "backend health timeout"; exit 13; }
  say "waiting ollama health (max 120s)"
  wait_health "http://localhost:11434/api/tags" 120 || warn "ollama not ready (manual: docker compose exec ollama ollama pull qwen2.5:7b)"
  say "OK Docker mode ready -> browser http://localhost:5173"
  exit 0
fi

# local mode: clean leftover mock first
stop_local

# Start mock Ollama (background)
say "starting mock Ollama (port $MOCK_PORT, log $LOG_DIR/mock-ollama.log)"
nohup npx tsx scripts/mock_ollama.ts --port "$MOCK_PORT" \
  >>"$LOG_DIR/mock-ollama.log" 2>&1 &
echo $! >"$MOCK_PID_FILE"
sleep 1
if ! curl -sf "http://127.0.0.1:${MOCK_PORT}/api/tags" >/dev/null 2>&1; then
  warn "mock Ollama not ready, waiting 5s..."
  sleep 5
fi

# Start backend + frontend (npm run dev, concurrently)
say "starting npm run dev (Vite 5173 + Fastify BFF 3000, log $LOG_DIR/dev.log)"
nohup npm run dev >>"$LOG_DIR/dev.log" 2>&1 &
DEV_PID=$!

cleanup() {
  warn "cleaning local processes..."
  kill "$DEV_PID" 2>/dev/null || true
  stop_local
}
trap cleanup EXIT INT TERM

say "waiting backend /health (max 60s)"
wait_health "http://127.0.0.1:3000/health" 60 || { err "backend health timeout, see $LOG_DIR/dev.log"; exit 13; }
say "waiting frontend Vite (max 30s)"
wait_health "http://127.0.0.1:5173/" 30 || warn "Vite not ready yet (may still be compiling)"

cat <<EOF

============================================================
Local demo ready
------------------------------------------------------------
  browser:        http://localhost:5173
  backend health: http://127.0.0.1:3000/health
  mock Ollama:    http://127.0.0.1:${MOCK_PORT}  (PID $(cat "$MOCK_PID_FILE"))
  logs:           $LOG_DIR/dev.log + $LOG_DIR/mock-ollama.log
============================================================

30s demo path:
  1) drug page click lecanemab card
  2) patient profile: MMSE=22 / family-shared / neurology / use-Ollama ON
  3) click next -> editor -> 5-stage scaffold (each sentence has [source=N])
  4) tick / edit any sentence -> go to "export"
  5) choose PDF -> download -> scan QR at bottom -> jump to FDA / CMS URL

stop: bash scripts/demo.sh --mode=stop
EOF

# Keep the script alive so background services persist; trap fires on Ctrl+C / TERM
say "press Ctrl+C to stop demo (or run: bash scripts/demo.sh --mode=stop)"
wait $DEV_PID 2>/dev/null || true