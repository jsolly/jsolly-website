# Repository security checks

Secrets, workflows, infrastructure templates, source code, and dependencies are checked through direct Git hooks and the single `ci` job in `.github/workflows/ci.yml`. Every scanner fails closed: a missing tool, an unreachable rule or advisory service, an empty scan, or any finding exits non-zero.

## Coverage

- **Pre-commit (`.git-hooks/pre-commit`)** runs offline `gitleaks` on the staged index (`gitleaks git --pre-commit --staged --ignore-gitleaks-allow`) alongside fast local checks (`biome ci`, `check:md`, `check:ts`). Slow network scanners stay off pre-commit.
- **Pre-push (`.git-hooks/pre-push`)** runs `gitleaks` over each pushed ref's outgoing commits, excluding the destination's advertised old commit when available locally. New refs scan their whole history. Removed secrets and non-HEAD refs are still checked. A shallow clone whose push reaches its cut-off history stops and names `git fetch --unshallow`.
- **CI (`.github/workflows/ci.yml`)** runs every security check inside the required `ci` job:
  - Pinned `gitleaks` range scan (`refs/remotes/origin/main..HEAD` on pull requests, `HEAD` on `main` pushes and manual dispatches), refusing 3+-parent merges that `--diff-merges=remerge` cannot read.
  - Path-scoped Semgrep `p/default` (`npm run check:semgrep` → `scripts/check-semgrep.ts` via `uvx`).
  - Path-scoped OSV-Scanner (`npm run check:osv` → `scripts/check-osv.sh`, verifying the pinned official binary by SHA-256).
  - Path-scoped `zizmor --online` and `npm run check:actions` (`scripts/check-actions.sh`: pinned `actionlint` + `shellcheck`) for `.github/workflows/`.
  - Path-scoped `cfn-lint` for `config/aws/*/template.json`.

Pre-push log options are `--root --text --diff-merges=remerge --no-color --no-textconv` plus the outgoing ref. CI's range scan uses `--text --diff-merges=remerge --no-color --no-textconv` with the branch range.

Semgrep metrics and version checking are disabled. Rules are fetched from `p/default`; that service-managed rule set can change independently of the pinned CLI. Generated output, installed dependencies, exported notebooks, and inert recipe evidence are excluded in `.semgrepignore`; `scripts/check-semgrep.ts` fails closed if any other file is skipped for an unexpected reason. Inline `nosemgrep` comments identify reviewed individual audit false positives and explain the trusted data or fixture boundary.

This repository has CloudFormation under `config/aws/` and no CDK. `cfn-lint` applies; `cdk-nag` and Checkov do not. Trivy stays excluded. Dependabot covers npm and full-SHA Actions with a seven-day proposal cooldown. `.npmrc` also enforces `min-release-age=7`.

## Installation and validation

Run `npm run worktree:init` once per clone to install locked dependencies and point `core.hooksPath` at `.git-hooks`. Ensure `uv` is installed on `PATH` for local scanners. The hooks and CI fetch the pinned, checksummed Gitleaks themselves through `scripts/gitleaks.sh`.

Run the CI scanners locally on demand:

```bash
npm run check:semgrep
npm run check:osv
npm run check:actions
```

Passing source checks does not prove a security app is installed or a check is required by GitHub rulesets.

## Dependency findings

Every OSV advisory blocks CI (`scripts/check-osv.sh` scans `package-lock.json` with `--no-resolve --no-ignore`).

The repository does not install the Vercel CLI. Production deploys through Vercel's Git integration; build, tests, and CI do not need the CLI. Removing that optional development tool removes its vulnerable Zod 3, glob, and minimatch consumers rather than forcing incompatible transitive upgrades. The site's runtime Zod dependency remains at 4.6.7.

The previous dated risk acceptances and Sandbox package-name exceptions are retired. Operational Vercel CLI use requires a separately maintained CLI outside this project's dependencies. It does not change the Git-based deployment process.
