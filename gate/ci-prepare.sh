#!/usr/bin/env bash
((BASH_VERSINFO[0] >= 5)) || { echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Fix: brew install bash; open a fresh shell and rerun repository setup." >&2; exit 1; }
# CI preparation only. This never reports a whole-gate pass.
set -euo pipefail
here="${BASH_SOURCE[0]}"
[[ "$here" == */* ]] || here="./$here"
ROOT="$(CDPATH='' cd -- "${here%/*}/.." && pwd -P)"
cd "$ROOT"
# shellcheck source=/dev/null
source "$ROOT/gate/gate-lib.sh"
run_step "bash floor" gate_check_bash_floor
# The tools this job's mise-action step installed and gate/check-mise-installs.sh recorded.
gate_use_pinned_tools node uv
# npm scripts run in private validation trees, whose clones hold no record; gate/run-pinned.sh reads
# this checkout's instead.
export GATE_PINNED_ROOT="$ROOT"
node gate/ci-gate.mjs prepare
