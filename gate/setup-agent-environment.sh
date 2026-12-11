#!/usr/bin/env bash
# Provision repo-owned Git hooks, pinned mise tools, npm dependencies and Chromium.
set -euo pipefail

here="${BASH_SOURCE[0]}"
[[ "$here" == */* ]] || here="./$here"
root="$(CDPATH='' cd -- "${here%/*}/.." && pwd -P)"
cd "$root"

# A fresh Linux cloud image may lack mise; install the pinned checksum-verified binary.
install_public_mise() (
  existing="$(command -v mise 2>/dev/null || true)"
  if [[ -n "$existing" && -x "$existing" ]]; then
    "$existing" --version >/dev/null
    exit 0
  fi
  local_version=2026.9.12
  destination='/usr/local/bin/mise'
  case "$(uname -s) $(uname -m)" in
    'Linux x86_64') asset="mise-v${local_version}-linux-x64"; expected=e79ae57945034903aee8aa2ea66b4c7ca9cd4f4edd5a8a78a589cbae6d0f428a ;;
    'Linux aarch64' | 'Linux arm64') asset="mise-v${local_version}-linux-arm64"; expected=f344c6961190ed2f68e595ed7cb4f03c36c17812bd608886bec799a3082180ff ;;
    *) echo "✗ Install mise on $(uname -s) $(uname -m), then rerun bash gate/setup-agent-environment.sh" >&2; exit 1 ;;
  esac
  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT
  curl --fail --silent --show-error --location --retry 3 --connect-timeout 10 --max-time 120 \
    "https://github.com/jdx/mise/releases/download/v${local_version}/${asset}" -o "$scratch/mise"
  python3 -c \
    'import hashlib, pathlib, sys; sys.exit(0 if hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest() == sys.argv[2] else "Downloaded mise checksum mismatch")' \
    "$scratch/mise" "$expected"
  chmod 0755 "$scratch/mise"
  if [[ -w "$(dirname "$destination")" ]]; then
    install -m 0755 "$scratch/mise" "$destination"
  else
    sudo -n install -m 0755 "$scratch/mise" "$destination"
  fi
)

# shellcheck source=/dev/null
source gate/gate-lib.sh

git config --local core.hooksPath .git-hooks
while IFS= read -r line; do
  [[ "$line" == worktree\ * ]] || continue
  worktree="${line#worktree }"
  scoped="$(git -C "$worktree" config --show-scope --get core.hooksPath 2>/dev/null)" || continue
  [[ "$scoped" != worktree$'\t'* ]] || git -C "$worktree" config --worktree core.hooksPath .git-hooks
done < <(git worktree list --porcelain)

install_public_mise
mise trust "$root/.mise.toml"
mise install --locked
gate_use_mise_tools node uv gitleaks osv-scanner actionlint shellcheck

if [[ -f package-lock.json ]]; then
  npm ci
fi

if [[ -x node_modules/.bin/playwright ]]; then
  if [[ "${PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:-}" =~ ^(1|true|TRUE)$ ]]; then
    echo '⚠ PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD is set — skipping Chromium install.' >&2
  else
    npm run --silent browser:install
  fi
fi

shims_line="$(mise activate bash --shims)"
if [[ -n "${CLAUDE_ENV_FILE:-}" ]] && ! grep -qxF -e "$shims_line" "$CLAUDE_ENV_FILE" 2>/dev/null; then
  printf '%s\n' "$shims_line" >>"$CLAUDE_ENV_FILE"
  echo "Appended mise's shims PATH line to $CLAUDE_ENV_FILE."
fi
echo 'Repository environment ready.'
printf '%s\n' "$shims_line"
