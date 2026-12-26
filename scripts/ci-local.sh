#!/usr/bin/env bash
# Local CI verification suite for agent-os (michaelmonetized/agent-os).
# Headless, OOM-safe (5 GB RAM / zram), fail-closed (zero GitHub Actions,
# zero external network calls, zero real-HOME mutation).
#
# Recommended invocation:
#   FLEET_CI_STRICT=1 ~/Projects/fleet-ci/run-ci.sh --no-pull <repo>
set -euo pipefail

unset CDPATH GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR \
  GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX \
  DISPLAY WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS \
  HYPRLAND_INSTANCE_SIGNATURE SWAYSOCK \
  GITLEAKS_CONFIG GITLEAKS_CONFIG_TOML \
  HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY \
  http_proxy https_proxy all_proxy no_proxy \
  ANTHROPIC_API_KEY AGENT_OS_STATE_DIR AGENT_OS_HOST AGENT_OS_PORT \
  AGENT_OS_TOKEN AGENT_OS_AUTO_COMMIT OPENCLAW_GATEWAY

usage() {
  cat <<'USAGE'
Usage: scripts/ci-local.sh [options]

Run agent-os's headless, OOM-safe, fail-closed local CI verification suite:
  1. Syntax, JSON & TypeScript checks (bash -n, JSON validation, Bun.Transpiler, tsc --noEmit)
  2. Offline Bun unit, CLI & loopback WebSocket test suite (tests/agent-os.test.ts)
  3. Gitleaks override + tracked .env / Anthropic token pattern guard
  4. Fail-closed gitleaks secret scan (post-remediation history, staged, and uncommitted files)

Options:
  --strict        Enforce strict mode (default behavior; kept for fleet uniformity)
  -h, --help      Show this help and exit

Environment overrides:
  FLEET_CI_REPO_DIR   Override target repository root (non-symlink)
  FLEET_CI_STRICT=1   Equivalent to --strict
USAGE
}

die() {
  printf 'ERROR [ci-local]: %s\n' "$*" >&2
  exit 1
}

die_usage() {
  printf 'ERROR [ci-local]: %s\n' "$*" >&2
  exit 2
}

bootstrap_path() {
  local new_path="" entry
  local -a old_entries=()
  IFS=':' read -r -a old_entries <<< "${PATH:-}"
  for entry in "${old_entries[@]}"; do
    [[ -n "$entry" ]] || continue
    case ":${new_path}:" in
      *":$entry:"*) ;;
      *) new_path="${new_path:+$new_path:}$entry" ;;
    esac
  done
  local -a fallback=(
    "$HOME/.local/bin"
    "$HOME/.vite-plus/bin"
    "$HOME/.bun/bin"
    "$HOME/.cargo/bin"
    "$HOME/.local/share/pnpm"
    "$HOME/.local/share/mise/shims"
  )
  for entry in "${fallback[@]}"; do
    if [[ -d "$entry" ]]; then
      case ":${new_path}:" in
        *":$entry:"*) ;;
        *) new_path="${new_path:+$new_path:}$entry" ;;
      esac
    fi
  done
  export PATH="$new_path"
}

resolve_bun_bin() {
  local candidate resolved
  candidate="$(command -v bun || true)"
  [[ -n "$candidate" ]] || die "Required tool not found on PATH: bun"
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

STRICT=0
if [[ "${FLEET_CI_STRICT:-0}" == "1" ]]; then
  STRICT=1
fi

while (( $# > 0 )); do
  case "$1" in
    --strict) STRICT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die_usage "Unknown option: $1 (use --help for usage)" ;;
  esac
done

bootstrap_path

SCRIPT_SOURCE="${BASH_SOURCE[0]}"
[[ -f "$SCRIPT_SOURCE" && ! -L "$SCRIPT_SOURCE" ]] || die "Refusing missing or symlinked script path: $SCRIPT_SOURCE"
SCRIPT_DIR="$(cd -- "$(dirname -- "$SCRIPT_SOURCE")" && pwd -P)"

if [[ -n "${FLEET_CI_REPO_DIR:-}" ]]; then
  [[ -d "$FLEET_CI_REPO_DIR" && ! -L "$FLEET_CI_REPO_DIR" ]] \
    || die "FLEET_CI_REPO_DIR must be an existing non-symlink directory: $FLEET_CI_REPO_DIR"
  REPO_DIR="$(realpath -e -- "$FLEET_CI_REPO_DIR")"
else
  REPO_DIR="$(realpath -e -- "$SCRIPT_DIR/..")"
fi

cd -- "$REPO_DIR"
[[ -f package.json && ! -L package.json ]] || die "package.json missing or symlink in $REPO_DIR"
[[ -f orchestrator.ts && ! -L orchestrator.ts ]] || die "orchestrator.ts missing or symlink in $REPO_DIR"

for tool in bash bun git jq gitleaks; do
  command -v "$tool" >/dev/null 2>&1 || die "Required tool not found on PATH: $tool"
done
BUN_BIN="$(resolve_bun_bin)"

# Disk-backed private CI_WORK inside canonical $HOME; NEVER delete caller's TMPDIR.
[[ -n "${HOME:-}" && -d "$HOME" ]] || die "HOME must be an existing directory"
REAL_HOME="$(realpath -e -- "$HOME")"

BASE_TMP=""
if [[ -n "${TMPDIR:-}" && -d "$TMPDIR" && ! -L "$TMPDIR" && -w "$TMPDIR" ]]; then
  canon_tmp="$(realpath -e -- "$TMPDIR")"
  fs_type="$(stat -f -c '%T' -- "$canon_tmp" 2>/dev/null || echo unknown)"
  if [[ "$canon_tmp" == "$REAL_HOME/"* && "$fs_type" != "tmpfs" ]]; then
    BASE_TMP="$canon_tmp"
  fi
fi
if [[ -z "$BASE_TMP" ]]; then
  [[ ! -L "$REAL_HOME/.cache" ]] || die "Refusing symlink cache directory: $REAL_HOME/.cache"
  mkdir -p -- "$REAL_HOME/.cache"
  [[ -d "$REAL_HOME/.cache" && ! -L "$REAL_HOME/.cache" && -w "$REAL_HOME/.cache" ]] \
    || die "Cache directory is not a writable non-symlink directory: $REAL_HOME/.cache"
  BASE_TMP="$REAL_HOME/.cache"
fi

CI_WORK=""
CLEANUP_DONE=0
declare -a BG_PIDS=()
cleanup() {
  local rc=$?
  if (( CLEANUP_DONE == 1 )); then
    return "$rc"
  fi
  CLEANUP_DONE=1
  set +e
  local pid
  for pid in "${BG_PIDS[@]}"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
  if [[ -n "${CI_WORK:-}" && -d "$CI_WORK" ]]; then
    rm -rf -- "$CI_WORK"
  fi
  return "$rc"
}
on_signal() {
  local sig_rc="$1"
  trap - INT TERM HUP
  cleanup
  exit "$sig_rc"
}
trap cleanup EXIT
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
trap 'on_signal 129' HUP

old_umask="$(umask)"
umask 077
CI_WORK="$(mktemp -d "$BASE_TMP/agent-os-ci.XXXXXX")"
mkdir -p -m 700 -- \
  "$CI_WORK/tmp" \
  "$CI_WORK/wt-scan" \
  "$CI_WORK/test-home/.config" \
  "$CI_WORK/test-home/.cache" \
  "$CI_WORK/test-home/.local/share" \
  "$CI_WORK/test-home/.local/state"
EMPTY_IGNORE="$CI_WORK/empty.gitleaksignore"
: > "$EMPTY_IGNORE"
umask "$old_umask"

export TMPDIR="$CI_WORK/tmp"
export TMP="$CI_WORK/tmp"
export TEMP="$CI_WORK/tmp"

if [[ "${NODE_OPTIONS:-}" != *"--max-old-space-size"* ]]; then
  export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--max-old-space-size=1024"
fi

stages_run=0
run_stage() {
  local label="$1"
  shift
  local start_s="$SECONDS"
  printf '\n=== [ci-local] %s ===\n' "$label"
  "$@"
  local elapsed=$((SECONDS - start_s))
  stages_run=$((stages_run + 1))
  printf -- '--- [ci-local] %s OK (%ds) ---\n' "$label" "$elapsed"
}

declare -a STAGE_LABELS=()
declare -a STAGE_LOGS=()
declare -a STAGE_ELAPSED_FILES=()
declare -a STAGE_PIDS=()

launch_stage() {
  local label="$1"
  shift
  local idx="${#STAGE_LABELS[@]}"
  local log_file="$CI_WORK/stage-${idx}.log"
  local elapsed_file="$CI_WORK/stage-${idx}.elapsed"
  STAGE_LABELS+=("$label")
  STAGE_LOGS+=("$log_file")
  STAGE_ELAPSED_FILES+=("$elapsed_file")
  (
    local start_s="$SECONDS"
    set -euo pipefail
    "$@"
    printf '%d' "$((SECONDS - start_s))" > "$elapsed_file"
  ) >"$log_file" 2>&1 &
  local pid=$!
  STAGE_PIDS+=("$pid")
  BG_PIDS+=("$pid")
}

wait_all_stages() {
  local failed=0 i rc elapsed
  for (( i = 0; i < ${#STAGE_PIDS[@]}; i++ )); do
    rc=0
    wait "${STAGE_PIDS[$i]}" || rc=$?
    elapsed=0
    if [[ -f "${STAGE_ELAPSED_FILES[$i]}" ]]; then
      elapsed="$(cat "${STAGE_ELAPSED_FILES[$i]}")"
    fi
    printf '\n=== [ci-local] %s ===\n' "${STAGE_LABELS[$i]}"
    cat "${STAGE_LOGS[$i]}"
    if (( rc == 0 )); then
      stages_run=$((stages_run + 1))
      printf -- '--- [ci-local] %s OK (%ds) ---\n' "${STAGE_LABELS[$i]}" "$elapsed"
    else
      printf -- '--- [ci-local] %s FAILED (rc=%d) ---\n' "${STAGE_LABELS[$i]}" "$rc" >&2
      failed=1
    fi
  done
  STAGE_LABELS=()
  STAGE_LOGS=()
  STAGE_ELAPSED_FILES=()
  STAGE_PIDS=()
  if (( failed != 0 )); then
    return 1
  fi
}

printf '[ci-local] repo=%s bun=%s strict=%d tmpdir=%s\n' \
  "$REPO_DIR" "$("$BUN_BIN" --version)" "$STRICT" "$TMPDIR"

# Hydrate node_modules from local Bun cache only if absent or incomplete (zero network).
hydrate_node_modules() {
  local had_nm=0
  [[ -d node_modules ]] && had_nm=1
  if ! env BUN_DO_NOT_TRACK=1 "$BUN_BIN" --no-env-file install --frozen-lockfile --offline --ignore-scripts; then
    if (( had_nm == 0 )) && [[ -d node_modules && ! -L node_modules ]]; then
      rm -rf -- node_modules
    fi
    return 1
  fi
}
if [[ ! -d node_modules || ! -d node_modules/nanoid || ( ! -x ./node_modules/.bin/tsgo && ! -x ./node_modules/.bin/tsc ) ]]; then
  run_stage "offline dependency hydrate (bun --frozen-lockfile --offline)" hydrate_node_modules
fi

resolve_typecheck_bin() {
  local os_part arch_part native_bin
  case "$(uname -s)" in
    Linux) os_part="linux" ;;
    Darwin) os_part="darwin" ;;
    *) os_part="" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch_part="x64" ;;
    aarch64|arm64) arch_part="arm64" ;;
    *) arch_part="" ;;
  esac
  if [[ -n "$os_part" && -n "$arch_part" ]]; then
    native_bin="./node_modules/@typescript/native-preview-${os_part}-${arch_part}/lib/tsgo"
    if [[ -x "$native_bin" && ! -L "$native_bin" ]]; then
      printf '%s' "$native_bin"
      return 0
    fi
  fi
  if [[ -x ./node_modules/.bin/tsgo ]]; then
    printf '%s' "./node_modules/.bin/tsgo"
    return 0
  fi
  if [[ -x ./node_modules/.bin/tsc ]]; then
    printf '%s' "./node_modules/.bin/tsc"
    return 0
  fi
  return 1
}

# Stage 1: Shell syntax, JSON validation, TS parse & strict typecheck (tsgo/tsc)
check_syntax_and_types() {
  local s
  for s in scripts/ci-local.sh agent-runner.sh start.sh; do
    [[ -f "$s" && ! -L "$s" ]] || die "Missing or symlinked Bash script: $s"
    printf 'bash -n -- %s\n' "$s"
    bash -n -- "$s"
  done

  local -a json_files=(package.json tsconfig.json)
  local jf
  for jf in "${json_files[@]}"; do
    [[ -f "$jf" && ! -L "$jf" ]] || die "Missing or symlinked JSON file: $jf"
  done

  local -a ts_files=(
    core.ts
    cli.ts
    agent-client.ts
    orchestrator.ts
    orchestrator-ui.ts
    mission-control-tasks.ts
    tests/agent-os.test.ts
  )
  local f
  for f in "${ts_files[@]}"; do
    [[ -f "$f" && ! -L "$f" ]] || die "Missing or symlinked TypeScript file: $f"
  done
  printf 'JSON + Bun.Transpiler TS parse check (%d JSON, %d TS files)\n' "${#json_files[@]}" "${#ts_files[@]}"
  BUN_DO_NOT_TRACK=1 "$BUN_BIN" --no-env-file --smol -e '
    import { readFileSync } from "node:fs";
    const sep = process.argv.indexOf("--ts");
    const jsonFiles = process.argv.slice(1, sep);
    const tsFiles = process.argv.slice(sep + 1);
    for (const file of jsonFiles) {
      JSON.parse(readFileSync(file, "utf8"));
      console.log("json-ok:", file);
    }
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    for (const file of tsFiles) {
      transpiler.transformSync(readFileSync(file, "utf8"));
      console.log("ts-ok:", file);
    }
  ' -- "${json_files[@]}" --ts "${ts_files[@]}"

  local tc_bin
  tc_bin="$(resolve_typecheck_bin)" \
    || die "Missing executable tsgo/tsc in ./node_modules (run bun install --frozen-lockfile)"
  printf 'Running %s --noEmit...\n' "$tc_bin"
  "$tc_bin" --noEmit
}

# Stage 2: Offline Bun unit, CLI & loopback WebSocket test suite
run_tests() {
  env \
    -u ANTHROPIC_API_KEY \
    -u AGENT_OS_STATE_DIR \
    -u AGENT_OS_HOST \
    -u AGENT_OS_PORT \
    -u AGENT_OS_TOKEN \
    -u AGENT_OS_AUTO_COMMIT \
    -u OPENCLAW_GATEWAY \
    HOME="$CI_WORK/test-home" \
    XDG_CONFIG_HOME="$CI_WORK/test-home/.config" \
    XDG_CACHE_HOME="$CI_WORK/test-home/.cache" \
    XDG_DATA_HOME="$CI_WORK/test-home/.local/share" \
    XDG_STATE_HOME="$CI_WORK/test-home/.local/state" \
    BUN_DO_NOT_TRACK=1 \
    "$BUN_BIN" --no-env-file --smol test --timeout=15000 --max-concurrency=4 < /dev/null
}

# Stage 3: Gitleaks override check + tracked .env / Anthropic token pattern guard
check_secret_guards() {
  local p
  for p in .gitleaks.toml .gitleaksignore; do
    if [[ -e "$p" || -L "$p" ]]; then
      die "Refusing unexpected gitleaks override file in repository root: $p"
    fi
  done
  local nested
  nested="$(find . \( -path './.git' -o -path './node_modules' \) -prune \
    -o \( -name '.gitleaks.toml' -o -name '.gitleaksignore' \) -print)"
  if [[ -n "$nested" ]]; then
    printf 'Unexpected gitleaks override file in repository:\n%s\n' "$nested" >&2
    return 1
  fi

  local file_list="$CI_WORK/checked-files.nul"
  local grep_list="$CI_WORK/grep-files.nul"
  : > "$file_list"
  : > "$grep_list"
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git ls-files -z >> "$file_list"
    git ls-files -z --others --exclude-standard >> "$file_list"
  else
    find . \( -path './.git' -o -path './node_modules' \) -prune -o -type f -print0 > "$file_list"
  fi

  local ant_re
  ant_re='sk-'"ant-"'(api|oat|admin)[0-9]{2}-[A-Za-z0-9_-]{10,}'

  local rel base grep_count=0
  while IFS= read -r -d '' rel; do
    rel="${rel#./}"
    [[ -n "$rel" && "$rel" != node_modules && "$rel" != node_modules/* ]] || continue
    base="$(basename -- "$rel")"
    if [[ ( "$base" == ".env" || "$base" == .env.* ) && "$base" != ".env.example" ]]; then
      die "Refusing tracked or non-ignored env file: $rel"
    fi
    if [[ -f "$rel" && ! -L "$rel" ]]; then
      printf '%s\0' "$rel" >> "$grep_list"
      grep_count=$((grep_count + 1))
    fi
  done < "$file_list"

  if (( grep_count > 0 )); then
    local matched
    matched="$(xargs -0 grep -lE -- "$ant_re" < "$grep_list" || true)"
    if [[ -n "$matched" ]]; then
      die "Potential Anthropic credential pattern detected in: $matched"
    fi
  fi

  printf 'No gitleaks overrides, tracked .env files, or Anthropic token patterns found (%d files checked).\n' "$grep_count"
}

copy_for_scan() {
  local rel="$1"
  [[ -n "$rel" ]] || return 1
  if [[ "$rel" == node_modules || "$rel" == node_modules/* ]]; then
    return 1
  fi
  if [[ "$rel" == /* || "$rel" == ".." || "$rel" == "../"* || "$rel" == *"/../"* || "$rel" == *"/.." ]]; then
    die "Refusing unsafe relative path during secret scan: $rel"
  fi
  [[ -f "$rel" && ! -L "$rel" ]] || return 1
  local canon
  canon="$(realpath -e -- "$rel")"
  [[ "$canon" == "$REPO_DIR/"* ]] || die "Refusing file resolving outside repo during secret scan: $rel -> $canon"
  local parent
  parent="$(dirname -- "$rel")"
  mkdir -p -- "$CI_WORK/wt-scan/$parent"
  cp -P -- "./$rel" "$CI_WORK/wt-scan/$rel"
  return 0
}

# Historical commit 65ee118 deleted the .env committed in 1af234f (present in 1af234f..2cdc9f0).
# Scan all commits strictly after 65ee118 when full history is present, falling back to full
# gitleaks git on shallow clones where 65ee118 is absent.
HISTORICAL_ENV_REMOVAL_COMMIT="65ee11869c16a3eade3ea76f7bb89b03c33bff05"

# Stage 4: Fail-closed gitleaks secret scan
run_gitleaks_scan() {
  local in_git=0 git_top canon_top
  git_top="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  if [[ -n "$git_top" && -d "$git_top" ]]; then
    canon_top="$(realpath -e -- "$git_top")"
    if [[ "$canon_top" == "$REPO_DIR" ]]; then
      in_git=1
    fi
  fi

  local wt_list="$CI_WORK/wt-files.nul"
  : > "$wt_list"

  local -a gl_pids=()
  local -a gl_logs=()

  if (( in_git == 1 )); then
    if git rev-parse --verify HEAD >/dev/null 2>&1; then
      if git cat-file -e "${HISTORICAL_ENV_REMOVAL_COMMIT}^{commit}" 2>/dev/null; then
        local post_count
        post_count="$(git rev-list --count --all "^${HISTORICAL_ENV_REMOVAL_COMMIT}" 2>/dev/null || echo 0)"
        if (( post_count > 0 )); then
          local gl_hist_log="$CI_WORK/gitleaks-hist.log"
          gl_logs+=("$gl_hist_log")
          (
            printf 'Scanning %d post-%s commit(s) with gitleaks...\n' "$post_count" "${HISTORICAL_ENV_REMOVAL_COMMIT:0:7}"
            env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML TMPDIR="$CI_WORK/tmp" \
              gitleaks git --log-opts="--full-history -m --all ^${HISTORICAL_ENV_REMOVAL_COMMIT}" \
              --no-banner --redact \
              --ignore-gitleaks-allow --gitleaks-ignore-path "$EMPTY_IGNORE"
          ) >"$gl_hist_log" 2>&1 &
          gl_pids+=("$!")
        else
          printf 'No commits after %s yet; scanning full working tree and staged changes.\n' "${HISTORICAL_ENV_REMOVAL_COMMIT:0:7}"
          git ls-files -z >> "$wt_list"
        fi
      else
        local gl_shallow_log="$CI_WORK/gitleaks-shallow.log"
        gl_logs+=("$gl_shallow_log")
        (
          printf 'Scanning git history (shallow clone) with gitleaks...\n'
          env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML TMPDIR="$CI_WORK/tmp" \
            gitleaks git --no-banner --redact \
            --ignore-gitleaks-allow --gitleaks-ignore-path "$EMPTY_IGNORE"
        ) >"$gl_shallow_log" 2>&1 &
        gl_pids+=("$!")
      fi
    fi

    local staged_rc=0
    git diff --cached --quiet -- || staged_rc=$?
    if (( staged_rc == 1 )); then
      local gl_staged_log="$CI_WORK/gitleaks-staged.log"
      gl_logs+=("$gl_staged_log")
      (
        printf 'Scanning staged changes with gitleaks...\n'
        env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML TMPDIR="$CI_WORK/tmp" \
          gitleaks git --staged --no-banner --redact \
          --ignore-gitleaks-allow --gitleaks-ignore-path "$EMPTY_IGNORE"
      ) >"$gl_staged_log" 2>&1 &
      gl_pids+=("$!")
    elif (( staged_rc > 1 )); then
      die "git diff --cached --quiet failed with exit code $staged_rc"
    fi

    git diff -z --name-only --diff-filter=ACMRT >> "$wt_list"
    git ls-files -z --others --exclude-standard >> "$wt_list"
  else
    find . \( -path './.git' -o -path './node_modules' \) -prune -o -type f -print0 > "$wt_list"
  fi

  local -A seen=()
  local copied=0 rel
  while IFS= read -r -d '' rel; do
    rel="${rel#./}"
    [[ -n "$rel" && -z "${seen[$rel]:-}" ]] || continue
    seen["$rel"]=1
    if copy_for_scan "$rel"; then
      copied=$((copied + 1))
    fi
  done < "$wt_list"

  if (( in_git == 0 && copied == 0 )); then
    die "No files found to scan in non-git directory $REPO_DIR"
  fi
  if (( copied > 0 )); then
    local gl_dir_log="$CI_WORK/gitleaks-dir.log"
    gl_logs+=("$gl_dir_log")
    (
      printf 'Scanning %d working-tree file(s) with gitleaks dir...\n' "$copied"
      env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML TMPDIR="$CI_WORK/tmp" \
        gitleaks dir --max-archive-depth 2 --no-banner --redact \
        --ignore-gitleaks-allow --gitleaks-ignore-path "$EMPTY_IGNORE" \
        -- "$CI_WORK/wt-scan"
    ) >"$gl_dir_log" 2>&1 &
    gl_pids+=("$!")
  fi

  local gl_failed=0 gi grc
  for (( gi = 0; gi < ${#gl_pids[@]}; gi++ )); do
    grc=0
    wait "${gl_pids[$gi]}" || grc=$?
    cat "${gl_logs[$gi]}"
    if (( grc != 0 )); then
      gl_failed=1
    fi
  done
  if (( gl_failed != 0 )); then
    return 1
  fi
}

# Run all 4 independent read-only CI stages concurrently and report in deterministic order.
launch_stage "syntax, JSON & TypeScript checks" check_syntax_and_types
launch_stage "offline bun test suite" run_tests
launch_stage "secret guard & override check" check_secret_guards
launch_stage "gitleaks secret scan" run_gitleaks_scan
wait_all_stages

printf '\n[ci-local] ALL STAGES PASSED (%d stages)\n' "$stages_run"
