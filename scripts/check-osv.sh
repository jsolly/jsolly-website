#!/usr/bin/env bash
# Scan every tracked lockfile for known-vulnerable dependencies with OSV-Scanner, applying
# root osv-scanner.toml when present. The binary is the official release, pinned by version and SHA-256 per
# platform below, verified before it runs and cached by digest.
# --no-resolve scans only what each lockfile pins. --no-ignore still scans a tracked lockfile that a
# .gitignore pattern matches; the excluded directories are installs and nested checkouts, never this
# repository's lockfiles. Needs network: the release download and OSV's advisory API (api.osv.dev).
# Run with no arguments, it scans the repository that contains this file (CI and `npm run check:osv`).
# Fail-closed: an unverified binary, no lockfile found, an API failure or any advisory exits non-zero.
((BASH_VERSINFO[0] >= 5)) || { echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Install Bash 5 or newer and run this command with that shell." >&2; exit 1; }
set -euo pipefail

OSV_SCANNER_VERSION=2.7.0

# sha256sum on Linux, shasum (Perl) on macOS; minimal Linux images may lack shasum. The file goes
# in on stdin and the digest is compared here, with no --check flags: macOS 27's sha256sum is
# BSD's, which rejects them, and every implementation prints the digest first.
sha256_matches() {
  local actual
  if command -v sha256sum >/dev/null; then actual="$(sha256sum <"$2")" || return 1
  elif command -v shasum >/dev/null; then actual="$(shasum -a 256 <"$2")" || return 1
  else echo "✗ $0 needs sha256sum or shasum to verify its pinned tools" >&2; exit 1
  fi
  [[ "${actual%% *}" == "$1" ]]
}

# Scan <directory> for lockfiles. The binary cache defaults to that tree's node_modules; set
# OSV_CACHE_DIR selects an explicit scanner cache.
osv_scan_directory() { # <directory>
  local root="$1" config cache bin platform digest url tmp
  local -a config_args=()
  [[ -d "$root" ]] || { echo "✗ osv scan root is not a directory: $root" >&2; return 1; }
  root="$(cd "$root" && pwd -P)"
  config="$root/osv-scanner.toml"
  [[ -f "$config" ]] && config_args=(--config "$config")

  case "$(uname -s):$(uname -m)" in
    Darwin:arm64) platform=darwin_arm64 digest=d4926ef8da134332543be276dff157e4c170f99ad91fc48e89448a8816bdf70b ;;
    Darwin:x86_64) platform=darwin_amd64 digest=e82c5df7ab0a42dff29a1cd0660711447b56b4c0483ff66ad8634df10fd81a45 ;;
    Linux:aarch64|Linux:arm64) platform=linux_arm64 digest=4061ef4c021ed3c47f203b818f337e351336cc5cd67c0274fc36bd1dfc728dd7 ;;
    Linux:x86_64) platform=linux_amd64 digest=160c6253e2922e9e0a6a9771c5c4c40a4b3c6090b34a3cdd5e80c96cc2e4218b ;;
    *) echo "✗ Unsupported OSV-Scanner platform: $(uname -s) $(uname -m)" >&2; return 1 ;;
  esac

  cache="${OSV_CACHE_DIR:-$root/node_modules/.cache/check-osv}"
  bin="$cache/osv-scanner-$digest"
  mkdir -p "$cache"
  if [[ -f "$bin" ]]; then
    sha256_matches "$digest" "$bin" \
      || { echo "✗ cached OSV-Scanner is corrupt: remove $bin and rerun" >&2; return 1; }
  else
    url="https://github.com/google/osv-scanner/releases/download/v$OSV_SCANNER_VERSION/osv-scanner_$platform"
    tmp="$(mktemp "$cache/download.XXXXXX")"
    if ! curl --fail --location --silent --show-error --connect-timeout 10 --max-time 120 "$url" --output "$tmp"; then
      rm -f "$tmp"
      echo "✗ could not download OSV-Scanner from $url" >&2
      return 1
    fi
    if ! sha256_matches "$digest" "$tmp"; then
      rm -f "$tmp"
      echo "✗ OSV-Scanner from $url does not match its pinned SHA-256 — verify the upstream release before changing the pin" >&2
      return 1
    fi
    chmod 755 "$tmp" || { rm -f "$tmp"; return 1; }
    mv "$tmp" "$bin"
  fi

  # Exit 0 clean; 1 advisories; 127 error; 128 no lockfile found. All but 0 fail the scan.
  (
    cd "$root"
    exec "$bin" scan source --recursive --no-resolve --no-ignore \
      --x-exclude "g:**/node_modules" --x-exclude "g:**/.git" --x-exclude "g:**/.venv" --x-exclude "g:**/.aws-sam" --x-exclude "g:**/.claude/worktrees" \
      "${config_args[@]}" "$root"
  )
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  (($# == 0)) || { echo "✗ usage: $0 (it takes no arguments; it scans the repository root)" >&2; exit 2; }
  osv_scan_directory "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi
