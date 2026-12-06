#!/usr/bin/env bash
((BASH_VERSINFO[0] >= 5)) || { echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Fix: brew install bash; open a fresh shell and rerun repository setup." >&2; exit 1; }
set -eo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"
# shellcheck source=/dev/null
source "$ROOT/gate/gate-lib.sh"

# The gitleaks archive and checksum mise.lock pins for this runner (ubuntu-24.04-arm), read without
# the version manager: this scan runs before any tool is installed.
download="$(gate_locked_download "$ROOT" gitleaks linux-arm64)"
read -r url checksum <<<"$download"
# Both the version and the url come from mise.lock, so the version must be plain x.y.z before it
# builds the one official release url the download may use, compared literally: a version holding
# /../ would otherwise yield a url that passes the compare and resolves to another repository.
# A pull request can put any bytes in both, so the refusals print them escaped (printf %q): a control
# character in the lock cannot rewrite the line that refuses it.
version="$(gate__locked_version "$ROOT" gitleaks "Fix: give mise.lock exactly one [[tools.gitleaks]] entry with a plain version = \"x.y.z\" line (relock it from .mise.toml)")"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  printf '✗ mise.lock pins gitleaks %q, which is not a plain x.y.z release version. Fix: pin gitleaks to a plain x.y.z release in .mise.toml and relock mise.lock\n' "$version" >&2
  exit 1
fi
official="https://github.com/gitleaks/gitleaks/releases/download/v$version/gitleaks_${version}_linux_arm64.tar.gz"
if [[ "$url" != "$official" ]]; then
  printf "✗ mise.lock's linux-arm64 gitleaks url is %q, not the official release %q. Fix: relock mise.lock so the linux-arm64 gitleaks entry downloads %q\n" "$url" "$official" "$official" >&2
  exit 1
fi
tmp="$(mktemp -d "${TMPDIR:-/tmp}/ci-gitleaks.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
curl --fail --location --silent --show-error --connect-timeout 10 --max-time 120 \
  "$url" --output "$tmp/gitleaks.tar.gz"
# The system hasher by absolute path, never one found on PATH.
echo "$checksum  $tmp/gitleaks.tar.gz" | /usr/bin/sha256sum --check
tar -xzf "$tmp/gitleaks.tar.gz" -C "$tmp"
# The archive checksum comes from mise.lock; the binary must also be the pinned release the local
# gate accepts (GATE_GITLEAKS_BIN_SHA256_*), so a relock alone cannot change the CI scanner's bytes.
gate__verify_gitleaks_bin "$tmp/gitleaks" "(extracted from the archive mise.lock pins). Fix: pin the GATE_GITLEAKS_VERSION release ($GATE_GITLEAKS_VERSION) in .mise.toml and mise.lock, or move GATE_GITLEAKS_VERSION and its GATE_GITLEAKS_BIN_SHA256_* hashes in gate/gate-lib.sh to the locked release" || exit 1
sudo install -m 755 "$tmp/gitleaks" /usr/local/bin/gitleaks
if [[ "$GITHUB_REF" != refs/heads/main ]]; then
  range="refs/remotes/origin/main..HEAD" # a PR, or a dispatch elsewhere: all it adds to main
else
  # Main: all since the nearest commit in this history with a green main push run, so a leak
  # keeps main red until it is dealt with. The run listing can lag, so read main's newest 100
  # push runs up to three times, until a read shows this run attempt (a dispatch is not a
  # push run, so its first successful read stands). Anchor on the last successful read
  # either way: each green run it lists scanned its own history, and this run's earlier
  # attempt is left out. Three failed reads fail the step; no green in history scans all.
  runs=""
  read_ok=""
  fresh=""
  for attempt in 1 2 3; do
    [[ "$attempt" == 1 ]] || sleep "$((attempt - 1))"
    if ! listed="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=100" --jq '.workflow_runs[] |
      "\(.id) \(.run_attempt) \(if .head_branch == "main" and .event == "push" and .conclusion == "success" then .head_sha else "-" end)"')"; then
      echo "::warning::reading main's push runs failed (read $attempt of 3)"
      continue
    fi
    runs="$listed"
    read_ok=1
    if [[ "$GITHUB_EVENT_NAME" != push ]] || grep -q "^$GITHUB_RUN_ID $GITHUB_RUN_ATTEMPT " <<<"$runs"; then
      fresh=1
      break
    fi
  done
  if [[ -z "$read_ok" ]]; then
    echo "::error::reading main's push runs failed three times"
    exit 1
  fi
  if [[ -z "$fresh" ]]; then
    echo "::warning::no read of main's push runs showed this run attempt, so the anchor may be older than it needs to be"
  fi
  declare -A green_runs=()
  while read -r id _ sha; do
    [[ "$id" == "$GITHUB_RUN_ID" || -z "$sha" || "$sha" == - ]] || green_runs[$sha]=1
  done <<<"$runs"
  green=""
  while read -r sha; do
    if [[ -n "${green_runs[$sha]:-}" ]]; then
      green="$sha"
      break
    fi
  done < <(git rev-list --topo-order HEAD)
  if [[ -z "$green" ]]; then
    echo "::warning::none of main's newest 100 push runs is green in this history; scanning all of it"
  fi
  range="${green:+$green..}HEAD"
fi
echo "Scanning $range"
# --text reads what .gitattributes or a NUL byte would show as binary. remerge shows what a
# two-parent merge alone introduces; a merge with more parents shows nothing. In --log-opts,
# --no-color and --no-textconv override git config that colors the log (gitleaks then parses
# none of it and passes) or rewrites a patch through a textconv driver. Without gitleaks' own
# --no-color, --verbose also prints the text on either side of a redacted match.
merges="$(git rev-list --min-parents=3 "$range")"
if [[ -n "$merges" ]]; then
  echo "::error::$range holds a merge with three or more parents, which the scan cannot read"
  exit 1
fi
# The scan reads the gate's own gitleaks policy, never one the checkout supplies.
gate_gitleaks_refuse_repo_policy HEAD
gate_gitleaks_run /usr/local/bin/gitleaks git --no-banner --no-color --redact --verbose --log-opts="--text --diff-merges=remerge --no-color --no-textconv $range"
