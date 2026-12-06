#!/usr/bin/env bash
((BASH_VERSINFO[0] >= 5)) || { echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Fix: brew install bash; open a fresh shell and rerun repository setup." >&2; exit 1; }
# Run one command with the repository-pinned tools first on PATH, never through the version manager or its shims.
#   bash gate/run-pinned.sh [<tool>…] -- <command> [<argument>…]
# Each <tool> is a mise.lock name (node, uv, gitleaks, osv-scanner) that must resolve inside the
# pinned-tools record at exactly its locked version (gate_use_pinned_tools). npm scripts that run a
# pinned tool go through this. The gate runs them in private validation trees, clones whose own Git
# directory holds no record, so the pre-commit gate and gate/ci-prepare.sh export GATE_PINNED_ROOT
# (the checkout whose record they checked) and this reads that checkout's record and mise.lock. A
# GATE_PINNED_ROOT whose .mise.toml and mise.lock differ from this tree's is refused, so a stale value
# or a partly staged pin change never runs another checkout's tools.
set -euo pipefail
# Builtins only until gate_use_pinned_tools refuses a shims directory on PATH.
here="${BASH_SOURCE[0]}"
[[ "$here" == */* ]] || here="./$here"
root="$(CDPATH='' cd -- "${here%/*}/.." && pwd -P)"
# shellcheck source=/dev/null
source "$root/gate/gate-lib.sh"
tools=()
while (($# > 0)) && [[ "$1" != -- ]]; do
  tools+=("$1")
  shift
done
if (($# < 2)); then
  echo 'usage: bash gate/run-pinned.sh [<tool>…] -- <command> [<argument>…]' >&2
  exit 2
fi
shift
pinned="${GATE_PINNED_ROOT:-$root}"
ROOT="$pinned" gate_use_pinned_tools ${tools[@]+"${tools[@]}"}
if [[ "$pinned" != "$root" ]]; then
  ours="$(gate_pins_digest "$root")"
  theirs="$(gate_pins_digest "$pinned")"
  if [[ "$ours" != "$theirs" ]]; then
    printf '✗ pinned tools: GATE_PINNED_ROOT %q pins other tools than %q: their .mise.toml and mise.lock differ, so its record does not apply here. Fix: unset a stale GATE_PINNED_ROOT, or stage the whole .mise.toml and mise.lock change and rerun bash gate/setup-agent-environment.sh\n' "$pinned" "$root" >&2
    exit 1
  fi
fi
exec "$@"
