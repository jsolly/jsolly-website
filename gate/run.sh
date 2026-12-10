#!/usr/bin/env bash
((BASH_VERSINFO[0] >= 5)) || { echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Fix: brew install bash; open a fresh shell and rerun repository setup." >&2; exit 1; }
# The full local gate (npm run gate): run it before push. CI runs the same checks (gate/ci-prepare.sh,
# the built shards and the Security workflow); it never deploys.
set -euo pipefail
here="${BASH_SOURCE[0]}"
[[ "$here" == */* ]] || here="./$here"
ROOT="$(CDPATH='' cd -- "${here%/*}/.." && pwd -P)"
cd "$ROOT"
# shellcheck source=/dev/null
source "$ROOT/gate/gate-lib.sh"
gate_use_mise_tools node uv gitleaks osv-scanner
echo "▶ full gate (jsolly-website)"
# Offline workflow and CloudFormation scans (zizmor, cfn-lint).
run_step "zizmor + cfn-lint" bash "$ROOT/gate/repo-python.sh" "$ROOT/gate/security-scan.py" commit --root "$ROOT"
# Semgrep and OSV-Scanner fail closed without semgrep.dev or api.osv.dev, so they stay off
# pre-commit and pre-push. The range is commits on HEAD that origin/main does not contain.
run_step "gitleaks (range)" gate_secrets_scan_unpushed
run_step "semgrep" bash "$ROOT/gate/repo-python.sh" "$ROOT/gate/security-scan.py" semgrep --root "$ROOT"
run_step "osv-scanner" bash "$ROOT/gate/repo-python.sh" "$ROOT/gate/security-scan.py" osv --root "$ROOT"
run_step "bash floor" gate_check_bash_floor
node gate/run-gate.mjs
echo "✓ full gate passed — Vercel deploys via GitHub integration after merge to main."
