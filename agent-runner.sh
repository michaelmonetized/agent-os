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

# Stream a potentially large file (capped to tail max_bytes) into a valid JSON message
# via stdin instead of argv, avoiding ARG_MAX crashes and bash memory spikes.
format_message_from_file() {
  local type="$1"
  local session_id="$2"
  local task_id="$3"
  local field_name="$4"
  local file_path="$5"
  local max_bytes="${6:-${AGENT_OS_MAX_RESULT_BYTES:-262144}}"

  local file_size=0
  if [[ -f "$file_path" ]]; then
    file_size="$(wc -c < "$file_path" | tr -d '[:space:]')"
  fi

  if (( file_size > max_bytes )); then
    local dropped=$(( file_size - max_bytes ))
    {
      printf '[... truncated %d earlier bytes ...]\n' "$dropped"
      tail -c "$max_bytes" -- "$file_path"
    } | jq -cRs \
      --arg type "$type" \
      --arg sessionId "$session_id" \
      --arg taskId "$task_id" \
      --arg key "$field_name" \
      '{type: $type, sessionId: $sessionId, taskId: $taskId, ($key): .}'
  else
    jq -cn \
      --arg type "$type" \
      --arg sessionId "$session_id" \
      --arg taskId "$task_id" \
      --arg key "$field_name" \
      --rawfile val "$file_path" \
      '{type: $type, sessionId: $sessionId, taskId: $taskId} + {($key): $val}'
  fi
}

# Parse all 4 inbox fields in a single jq invocation (NUL-delimited, newline-safe).
parse_inbox() {
  local inbox_file="$1"
  jq -j '
    (.sessionId // ""), "\u0000",
    (.task.id // ""), "\u0000",
    (.task.title // ""), "\u0000",
    (.task.description // ""), "\u0000"
  ' -- "$inbox_file"
}

wait_for_inbox() {
  local dir="$1"
  if [[ -f "${dir}/inbox.json" ]]; then
    return 0
  fi
  if command -v inotifywait >/dev/null 2>&1; then
    inotifywait -qq -e close_write,moved_to,create -t 30 -- "$dir" >/dev/null 2>&1 || true
  else
    read -r -t 1 <> <(:) 2>/dev/null || sleep 1
  fi
}

send_message() {
  local type="$1"
  local field_name="${2:-}"
  local field_value="${3:-}"
  format_message "$type" "$SESSION_ID" "$TASK_ID" "$field_name" "$field_value" >> "${TEMP_DIR}/outbox.json"
}

send_file_message() {
  local type="$1"
  local field_name="$2"
  local file_path="$3"
  format_message_from_file "$type" "$SESSION_ID" "$TASK_ID" "$field_name" "$file_path" >> "${TEMP_DIR}/outbox.json"
}

execute_task() {
  local task_title="$1"
  local task_description="$2"

  printf '%b📋 Task: %s%b\n' "$YELLOW" "$task_title" "$NC"
  printf '%bDescription: %s%b\n\n' "$YELLOW" "$task_description" "$NC"

  local -a zsh_flags=(-c)
  if [[ "${AGENT_OS_INTERACTIVE_SHELL:-0}" == "1" ]]; then
    zsh_flags=(-i -c)
  fi

  # Pass all untrusted metadata via env into a single-quoted zsh script
  set +e
  env \
    AGENT_NAME="$AGENT_NAME" \
    TASK_ID="$TASK_ID" \
    SESSION_ID="$SESSION_ID" \
    TASK_TITLE="$task_title" \
    TASK_DESCRIPTION="$task_description" \
    zsh "${zsh_flags[@]}" '
      if [ "${AGENT_OS_SKIP_ZSHRC:-0}" != "1" ] && [[ ! -o interactive ]]; then
        [ -f ~/.zshrc ] && source ~/.zshrc
      fi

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
      local title="" description=""
      {
        IFS= read -r -d '' SESSION_ID
        IFS= read -r -d '' TASK_ID
        IFS= read -r -d '' title
        IFS= read -r -d '' description
      } < <(parse_inbox "${TEMP_DIR}/inbox.json")

      send_message "task_start"

      if execute_task "$title" "$description"; then
        send_file_message "task_complete" "result" "${TEMP_DIR}/transcript.log"
        printf '%b✅ Task completed%b\n' "$GREEN" "$NC"
      else
        local rc=$?
        send_message "task_failed" "error" "Task failed with exit code ${rc}"
        printf '%b❌ Task failed (exit %d)%b\n' "$RED" "$rc" "$NC"
      fi

      rm -f -- "${TEMP_DIR}/inbox.json"
    else
      wait_for_inbox "$TEMP_DIR"
    fi
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
