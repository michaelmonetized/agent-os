#!/usr/bin/env bash

###############################################################################
# HurleyUS Agent OS - Agent Runner
#
# Usage: agent-runner.sh [agent-name] [orchestrator-port]
# Example: agent-runner.sh codex-dev 9999
#
# This script:
# 1. Polls a private inbox directory for task assignments
# 2. Executes tasks in an interactive zsh shell (with optional ~/.zshrc context)
# 3. Records transcripts and writes JSON status messages to outbox.json
###############################################################################

set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: agent-runner.sh [agent-name] [orchestrator-port]

Options:
  -h, --help    Show this help and exit

Environment overrides:
  AGENT_OS_HOST         Orchestrator host (default: 127.0.0.1)
  AGENT_OS_AUTO_COMMIT  Set to 1 to allow interactive git commit prompt on exit 0
USAGE
}

generate_agent_id() {
  if command -v uuidgen >/dev/null 2>&1; then
    uuidgen | cut -d- -f1
  elif [[ -r /proc/sys/kernel/random/uuid ]]; then
    cut -d- -f1 /proc/sys/kernel/random/uuid
  else
    printf '%s-%s\n' "$(date +%s)" "$$"
  fi
}

# Build valid, injection-safe JSON messages via jq (no duplicate keys)
format_message() {
  local type="$1"
  local session_id="$2"
  local task_id="$3"
  local field_name="${4:-}"
  local field_value="${5:-}"

  if [[ -n "$field_name" ]]; then
    jq -cn \
      --arg type "$type" \
      --arg sessionId "$session_id" \
      --arg taskId "$task_id" \
      --arg key "$field_name" \
      --arg val "$field_value" \
      '{type: $type, sessionId: $sessionId, taskId: $taskId} + {($key): $val}'
  else
    jq -cn \
      --arg type "$type" \
      --arg sessionId "$session_id" \
      --arg taskId "$task_id" \
      '{type: $type, sessionId: $sessionId, taskId: $taskId}'
  fi
}

send_message() {
  local type="$1"
  local field_name="${2:-}"
  local field_value="${3:-}"
  format_message "$type" "$SESSION_ID" "$TASK_ID" "$field_name" "$field_value" >> "${TEMP_DIR}/outbox.json"
}

execute_task() {
  local task_title="$1"
  local task_description="$2"

  printf '%b📋 Task: %s%b\n' "$YELLOW" "$task_title" "$NC"
  printf '%bDescription: %s%b\n\n' "$YELLOW" "$task_description" "$NC"

  # Pass all untrusted metadata via env into a single-quoted zsh script
  set +e
  env \
    AGENT_NAME="$AGENT_NAME" \
    TASK_ID="$TASK_ID" \
    SESSION_ID="$SESSION_ID" \
    TASK_TITLE="$task_title" \
    TASK_DESCRIPTION="$task_description" \
    zsh -i -c '
      [ -f ~/.zshrc ] && source ~/.zshrc

      printf "=== Agent Context ===\n"
      printf "AGENT_NAME: %s\nTASK_ID: %s\n\n" "$AGENT_NAME" "$TASK_ID"

      [ -f ~/.hurleyus/GOALS ] && source ~/.hurleyus/GOALS
      [ -f ~/.hurleyus/TASKS ] && source ~/.hurleyus/TASKS

      printf "=== Executing Task ===\n"
      (
        eval "$TASK_DESCRIPTION"
      )
      task_status=$?

      if [ "$task_status" -eq 0 ] && [ -t 0 ] && [ "${AGENT_OS_AUTO_COMMIT:-0}" = "1" ] && git rev-parse --git-dir >/dev/null 2>&1; then
        printf "\nGit Status:\n"
        git status --short
        printf "\n"
        if read -q "?Commit changes? (y/n) "; then
          printf "\n"
          git add -A
          git commit -m "[$AGENT_NAME] Task: $TASK_TITLE"
          git push origin HEAD
          printf "✅ Committed and pushed\n"
        else
          printf "\n"
        fi
      fi

      exit "$task_status"
    ' 2>&1 | tee "${TEMP_DIR}/transcript.log"
  local task_rc="${PIPESTATUS[0]}"
  set -e
  return "$task_rc"
}

main() {
  if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
    usage
    exit 0
  fi

  command -v jq >/dev/null 2>&1 || {
    printf 'ERROR: jq is required by agent-runner.sh\n' >&2
    exit 1
  }

  AGENT_NAME="${1:-agent-$(generate_agent_id)}"
  ORCHESTRATOR_PORT="${2:-${AGENT_OS_PORT:-9999}}"
  ORCHESTRATOR_HOST="${AGENT_OS_HOST:-127.0.0.1}"

  [[ "$AGENT_NAME" =~ ^[A-Za-z0-9._-]+$ ]] || {
    printf 'ERROR: Invalid agent name (expected [A-Za-z0-9._-]+): %s\n' "$AGENT_NAME" >&2
    exit 1
  }
  [[ "$ORCHESTRATOR_PORT" =~ ^[0-9]+$ ]] && (( ORCHESTRATOR_PORT >= 1 && ORCHESTRATOR_PORT <= 65535 )) || {
    printf 'ERROR: Invalid orchestrator port (expected 1-65535): %s\n' "$ORCHESTRATOR_PORT" >&2
    exit 1
  }

  ORCHESTRATOR_URL="ws://${ORCHESTRATOR_HOST}:${ORCHESTRATOR_PORT}?agent=${AGENT_NAME}"

  RED='\033[0;31m'
  GREEN='\033[0;32m'
  YELLOW='\033[1;33m'
  BLUE='\033[0;34m'
  NC='\033[0m'

  printf '%b🚀 Agent: %s%b\n' "$BLUE" "$AGENT_NAME" "$NC"
  printf '%bConnecting to: %s%b\n' "$BLUE" "$ORCHESTRATOR_URL" "$NC"

  SESSION_ID=""
  TASK_ID=""
  local old_umask
  old_umask="$(umask)"
  umask 077
  TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-os-XXXXXX")"
  chmod 700 -- "$TEMP_DIR"
  umask "$old_umask"

  cleanup() {
    if [[ -n "${TEMP_DIR:-}" && -d "$TEMP_DIR" ]]; then
      rm -rf -- "$TEMP_DIR"
    fi
  }
  trap cleanup EXIT
  trap 'printf "%bAgent shutting down...%b\n" "$YELLOW" "$NC"; exit 0' INT TERM

  while true; do
    if [[ -f "${TEMP_DIR}/inbox.json" ]]; then
      SESSION_ID="$(jq -r '.sessionId // ""' "${TEMP_DIR}/inbox.json")"
      TASK_ID="$(jq -r '.task.id // ""' "${TEMP_DIR}/inbox.json")"
      local title description
      title="$(jq -r '.task.title // ""' "${TEMP_DIR}/inbox.json")"
      description="$(jq -r '.task.description // ""' "${TEMP_DIR}/inbox.json")"

      send_message "task_start"

      if execute_task "$title" "$description"; then
        local result
        result="$(cat "${TEMP_DIR}/transcript.log")"
        send_message "task_complete" "result" "$result"
        printf '%b✅ Task completed%b\n' "$GREEN" "$NC"
      else
        local rc=$?
        send_message "task_failed" "error" "Task failed with exit code ${rc}"
        printf '%b❌ Task failed (exit %d)%b\n' "$RED" "$rc" "$NC"
      fi

      rm -f -- "${TEMP_DIR}/inbox.json"
    fi

    sleep 1
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
