# shellcheck shell=bash
# Shared helpers for .git-hooks/ and gate/run.sh.
if [ "${BASH_VERSINFO[0]:-0}" -lt 5 ]; then
  echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Fix: brew install bash and open a new shell." >&2
  # shellcheck disable=SC2317
  return 1 2>/dev/null || exit 1
fi

gate_enter_committing_tree() {
  local shim="$1" shim_root cwd_root hook own
  hook="${shim##*/}"
  [[ "$shim" == */* ]] || shim="./$shim"
  shift
  shim_root="$(CDPATH='' cd -- "${shim%/*}/.." && pwd -P)"
  ROOT="$shim_root"
  if cwd_root="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR -u GIT_INDEX_FILE git rev-parse --show-toplevel 2>/dev/null)"; then
    ROOT="$cwd_root"
  fi
  if [[ "$shim_root" != "$ROOT" ]]; then
    own="$ROOT/.git-hooks/$hook"
    [[ -x "$own" ]] || { echo "✗ $ROOT has no executable .git-hooks/$hook" >&2; exit 1; }
    [[ "$own" -ef "$shim" ]] || exec "$own" "$@"
  fi
  cd "$ROOT" || return 1
}

gate_use_mise_tools() {
  local env tool
  local -x MISE_TRUSTED_CONFIG_PATHS="$PWD"
  command -v mise >/dev/null || {
    echo "✗ mise is not on PATH. Fix: bash gate/setup-agent-environment.sh" >&2
    return 1
  }
  env="$(mise env --shell bash)" || {
    echo "✗ mise env failed in $PWD. Fix: bash gate/setup-agent-environment.sh" >&2
    return 1
  }
  eval "$env"
  for tool in "$@"; do
    command -v "$tool" >/dev/null || {
      echo "✗ $tool is missing from PATH. Fix: bash gate/setup-agent-environment.sh" >&2
      return 1
    }
  done
}

run_step() {
  local label="$1"; shift
  printf '• %s\n' "$label"
  local _out _rc=0
  _out="$("$@" 2>&1)" || _rc=$?
  [ "$_rc" -eq 0 ] && return 0
  printf '%s\n' "$_out" >&2
  printf '✗ step failed: %s (exit %d)\n' "$label" "$_rc" >&2
  return "$_rc"
}
