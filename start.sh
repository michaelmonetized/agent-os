#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
cd -- "$SCRIPT_DIR"

echo "🚀 HurleyUS Agent OS — Startup"
echo "================================"
echo ""

# Install dependencies only when missing or lockfile/manifest changed (avoid duplicate installs)
DEPS_STAMP="node_modules/.agent-os-deps.stamp"
NEEDS_INSTALL=0
if [[ "${AGENT_OS_FORCE_INSTALL:-0}" == "1" || ! -d node_modules ]]; then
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
  if bun install --frozen-lockfile --offline --ignore-scripts 2>/dev/null \
    || bun install --frozen-lockfile; then
    touch "$DEPS_STAMP" 2>/dev/null || true
  else
    echo "⚠️  Dependencies may already be installed"
  fi
else
  echo "📦 Dependencies up to date (skipping bun install)"
fi
echo ""

# Load tasks
echo "📋 Loading Mission Control Phase 1 tasks..."
bun cli.ts load-mission-control
echo ""

# Show status
echo "📊 Project Status:"
bun cli.ts status
echo ""

# Ask to run
echo "🔥 Ready to start task processing."
echo "   Run: bun cli.ts run-orchestrator"
echo ""
