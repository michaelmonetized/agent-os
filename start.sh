#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
cd -- "$SCRIPT_DIR"

resolve_bun_bin() {
  local candidate resolved
  candidate="$(command -v bun || true)"
  if [[ -z "$candidate" ]]; then
    printf 'ERROR: bun not found on PATH\n' >&2
    exit 1
  fi
  resolved="$(realpath -e -- "$candidate" 2>/dev/null || printf '%s' "$candidate")"
  if [[ "$(basename -- "$resolved")" == "mise" ]] && command -v mise >/dev/null 2>&1; then
    local mise_bun
    mise_bun="$(mise which bun 2>/dev/null || true)"
    if [[ -n "$mise_bun" && -x "$mise_bun" ]]; then
      printf '%s' "$mise_bun"
      return 0
    fi
  fi
  printf '%s' "$candidate"
}

BUN_BIN="$(resolve_bun_bin)"

echo "🚀 HurleyUS Agent OS — Startup"
echo "================================"
echo ""

# Install dependencies only when missing or lockfile/manifest changed (avoid duplicate installs)
DEPS_STAMP="node_modules/.agent-os-deps.stamp"
NEEDS_INSTALL=0
if [[ "${AGENT_OS_FORCE_INSTALL:-0}" == "1" || ! -d node_modules || ! -d node_modules/nanoid ]]; then
  NEEDS_INSTALL=1
elif [[ -f "$DEPS_STAMP" ]]; then
  if [[ package.json -nt "$DEPS_STAMP" ]] || [[ -f bun.lock && bun.lock -nt "$DEPS_STAMP" ]]; then
    NEEDS_INSTALL=1
  fi
elif [[ package.json -nt node_modules ]] || [[ -f bun.lock && bun.lock -nt node_modules ]]; then
  NEEDS_INSTALL=1
fi

if (( NEEDS_INSTALL == 1 )); then
  echo "📦 Installing dependencies..."
  if "$BUN_BIN" install --frozen-lockfile --offline --ignore-scripts 2>/dev/null \
    || "$BUN_BIN" install --frozen-lockfile; then
    touch "$DEPS_STAMP" 2>/dev/null || true
  else
    echo "⚠️  Dependencies may already be installed"
  fi
else
  echo "📦 Dependencies up to date (skipping bun install)"
fi
echo ""

# Load tasks and show status in a single Bun launch
echo "📋 Loading Mission Control Phase 1 tasks & checking status..."
"$BUN_BIN" cli.ts load-mission-control --status
echo ""

# Ask to run
echo "🔥 Ready to start task processing."
echo "   Run: bun cli.ts run-orchestrator"
echo ""
