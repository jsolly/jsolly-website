#!/usr/bin/env bash
# The full local gate (npm run gate): run before push. Never deploys.
set -euo pipefail

here="${BASH_SOURCE[0]}"
[[ "$here" == */* ]] || here="./$here"
ROOT="$(CDPATH='' cd -- "${here%/*}/.." && pwd -P)"
cd "$ROOT"
# shellcheck source=/dev/null
source "$ROOT/gate/gate-lib.sh"
gate_use_mise_tools node uv gitleaks osv-scanner actionlint shellcheck

echo "▶ full gate (jsolly-website)"
run_step "zizmor + cfn-lint" python3 "$ROOT/gate/security-scan.py" commit --root "$ROOT"
git rev-parse -q --verify refs/remotes/origin/main >/dev/null || {
  echo "✗ missing refs/remotes/origin/main. Fix: git fetch origin main:refs/remotes/origin/main" >&2
  exit 3
}
run_step "gitleaks (range)" gitleaks git --no-banner --no-color --redact --log-opts="--text --diff-merges=remerge --no-color --no-textconv refs/remotes/origin/main..HEAD"
run_step "semgrep" python3 "$ROOT/gate/security-scan.py" semgrep --root "$ROOT"
run_step "osv-scanner" python3 "$ROOT/gate/security-scan.py" osv --root "$ROOT"

run_step "biome ci" npx --no-install biome ci --config-path=config/quality/biome.settings.jsonc . --error-on-warnings
run_step "yaml lint" npm run --silent check:yaml
run_step "knip" npm run --silent check:knip
run_step "legacy redirects" npm run --silent redirects:check
run_step "recipe data" npm run --silent recipes:check
run_step "actionlint" npm run --silent check:actions
run_step "markdown lint" npm run --silent check:md
run_step "types" npm run --silent check:ts
run_step "unit tests" npm test
run_step "build + CSP" npm run --silent build

# Temporary cloud-session fallback (Todoist 6j3qXFvGP5QhCRP5): skip built browser
# tests only when Playwright downloads are explicitly switched off outside CI and
# no Chromium headless shell is installed.
skip_browser=0
if [[ -z "${CI:-}" && "${PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:-}" =~ ^(1|true|TRUE)$ ]]; then
  if ! node -e 'import("playwright").then(async ({chromium}) => { const b = await chromium.launch(); await b.close(); }).catch(() => process.exit(1));'; then
    skip_browser=1
    echo "⚠ Chromium headless shell is missing and PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD is set — skipping built tests locally; CI runs them." >&2
  fi
fi

if ((skip_browser == 0)); then
  run_step "built tests" npm run --silent test:built
fi

echo "✓ full gate passed — Vercel deploys via GitHub integration after merge to main."
