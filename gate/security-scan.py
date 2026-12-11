#!/usr/bin/env python3
"""Pinned security scanners shared by pre-commit, the local gate and CI."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys

VERSIONS = {"semgrep": "1.182.1", "zizmor": "1.31.1", "cfn-lint": "1.58.0"}
TIMEOUT_SECONDS = 300


def binary(name):
    found = shutil.which(name)
    if found:
        return found
    if os.environ.get("GITHUB_ACTIONS"):
        raise RuntimeError(f"Missing {name}. Add it to this job's mise-action install_args.")
    raise RuntimeError(f"Missing {name}. Run bash gate/setup-agent-environment.sh.")


def run(args, root):
    print("security: " + " ".join(map(str, args)), file=sys.stderr)
    subprocess.run(args, cwd=root, check=True, stdout=sys.stderr, timeout=TIMEOUT_SECONDS)


def python_tool(name, args, root):
    run([binary("uvx"), "--from", f"{name}=={VERSIONS[name]}", name, *args], root)


def structural(root):
    python_tool("zizmor", ["--offline", ".github/workflows"], root)
    templates = sorted(str(p.relative_to(root)) for p in (root / "config/aws").rglob("template.json"))
    if templates:
        python_tool("cfn-lint", templates, root)


def semgrep_scan(root):
    python_tool(
        "semgrep",
        [
            "scan", "--config", "p/default", "--error",
            "--metrics", "off", "--disable-version-check",
            "--x-ignore-semgrepignore-files",
            "--exclude", ".git", "--exclude", ".astro", "--exclude", "dist",
            "--exclude", "node_modules", "--exclude", "public/notebooks",
            "--exclude", "docs/recipes-evidence", ".",
        ],
        root,
    )


def osv_scan(root):
    run([binary("osv-scanner"), "scan", "source", "--lockfile", "package-lock.json", "--all-vulns"], root)


def history_secrets(root):
    run(
        [
            binary("gitleaks"), "git", "--redact", "--no-banner",
            "--log-opts=--text --diff-merges=remerge --no-color --no-textconv --all",
        ],
        root,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("commit", "ci", "semgrep", "osv"))
    parser.add_argument("--root", type=Path, default=Path.cwd())
    args = parser.parse_args()
    root = args.root.resolve(strict=True)
    try:
        if args.phase == "commit":
            structural(root)
        elif args.phase == "semgrep":
            semgrep_scan(root)
        elif args.phase == "osv":
            osv_scan(root)
        else:
            history_secrets(root)
            structural(root)
            semgrep_scan(root)
            osv_scan(root)
    except (OSError, RuntimeError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        print(f"security scan failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
