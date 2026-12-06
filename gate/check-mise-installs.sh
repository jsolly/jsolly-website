#!/usr/bin/env bash
((BASH_VERSINFO[0] >= 5)) || { echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Fix: brew install bash; open a fresh shell and rerun repository setup." >&2; exit 1; }
# CI runs this right after each mise-action step, with that step's install_args. The step adds each
# tool's install directory to PATH (export_path) and no shims (add_shims_to_path: false); this proves
# every named tool now resolves under the version manager's installs directory at exactly its mise.lock
# version, not to a shim or a tool the runner image preinstalls. Any other result fails the job.
# It then records those install directories in the pinned-tools record, as repository setup does
# locally, so the job's gate and scans run them through gate_use_pinned_tools like any clone.
#   check-mise-installs.sh <tool>…   mise.lock names: node, uv, gitleaks, osv-scanner
set -euo pipefail
here="${BASH_SOURCE[0]}"
[[ "$here" == */* ]] || here="./$here"
ROOT="$(CDPATH='' cd -- "${here%/*}/.." && pwd -P)"
cd "$ROOT"
(($# > 0)) || { echo "usage: check-mise-installs.sh <tool>…" >&2; exit 2; }
# shellcheck source=/dev/null
source "$ROOT/gate/gate-lib.sh"
# Its shims refusal names the workflow fix: repository setup never runs in CI.
gate_refuse_mise_shims "Fix: set add_shims_to_path: false on each mise-action step of the job, and add no shims directory to PATH in an earlier step." || exit 1

# Where the version manager installs each tool, under the data directory gate__mise_data_dir derives.
installs="$(gate__mise_data_dir)/installs"
# What the reader of a refusal here does: fix the workflow or the pins, never run setup. The workflow
# contract test already holds each mise-action step's install_args, shims and cache settings, so only the
# missing-PATH-entry and wrong-directory refusals name them.
lock_fix="Fix: pin the tool in .mise.toml and commit mise.lock with exactly one entry for it, or stop checking it in this job"
dir_fix="(installed by this job's mise-action step). Fix: give the job a MISE_DATA_DIR that is a plain absolute directory with no control, colon or other PATH-breaking character, then rerun this job"
ci_fix="(installed by this job's mise-action step). Fix: if .mise.toml or mise.lock moved this tool's pin, rerun this job; otherwise the installed release is not the locked one: find which earlier step replaced it"
# A gitleaks whose bytes or version are not the pinned release is not an install_args problem.
gitleaks_fix="(installed by this job's mise-action step). Fix: keep gitleaks' pin in .mise.toml and mise.lock in step with GATE_GITLEAKS_VERSION and its GATE_GITLEAKS_BIN_SHA256_* hashes in gate/gate-lib.sh; if they already agree, treat this binary as untrusted and find which earlier step replaced it"
failed=0
dirs=()
declare -A seen=()
for tool in "$@"; do
  want="$(gate__locked_version "$ROOT" "$tool" "$lock_fix")" || { failed=1; continue; }
  bin="$(type -P "$tool")" || {
    echo "✗ $tool is not on PATH after mise-action installed it. Fix: add $tool to the install_args of the job's mise-action step before this check, with add_shims_to_path: false" >&2
    failed=1
    continue
  }
  if [[ "$bin" != "$installs"/*/"$want"/* ]]; then
    # The locked version comes from mise.lock, which a pull request can change, so it prints escaped.
    printf "✗ %s resolves to %q, not to the %s %q install under %q. Fix: install %s with the job's mise-action step before this check, and put nothing ahead of its install directory on PATH\n" "$tool" "$bin" "$tool" "$want" "$installs" "$tool" >&2
    failed=1
    continue
  fi
  # The directory is checked before anything in it runs: Bash names a command it cannot execute raw.
  gate__check_pinned_dir "${bin%/*}" "$dir_fix" || { failed=1; continue; }
  fix="$ci_fix"
  [[ "$tool" != gitleaks ]] || fix="$gitleaks_fix"
  gate__require_locked_version "$ROOT" "$tool" "$bin" "$fix" || { failed=1; continue; }
  [[ -n "${seen[${bin%/*}]:-}" ]] || { seen[${bin%/*}]=1; dirs+=("${bin%/*}"); }
  echo "✓ $tool $want: $bin"
done
((failed == 0)) || exit 1

gate_write_pinned_tools_record "$ROOT" "rerun this job" "${dirs[@]}" || exit 1
echo "✓ recorded the pinned tools in $(gate_pinned_tools_record "$ROOT")"
