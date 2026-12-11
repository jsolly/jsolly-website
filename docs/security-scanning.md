# Repository security checks

`gate/security-scan.py` owns Semgrep, OSV-Scanner, zizmor, cfn-lint and CI's
gitleaks history scan. Staged and outgoing gitleaks scans run directly from
`.git-hooks/pre-commit`, `.git-hooks/pre-push` and `gate/run.sh`.
Git runs the checkout's own copy.

Secrets and known-bad code stop at four stages (John, 2026-12-10). Every scan
fails closed: a missing tool, an unreachable rule or advisory service, an empty
scan or any finding exits non-zero. There is no scanner-service skip.

## Coverage

- Pre-commit (`.git-hooks/pre-commit`) runs offline gitleaks on the staged index
  (`gitleaks git --pre-commit --staged`) with its other fast checks, and zizmor
  workflow checks and cfn-lint for every `config/aws/*/template.json` (the
  migration backup and client-error stacks). Semgrep and OSV-Scanner stay off
  this path.
- Pre-push (`.git-hooks/pre-push`) runs only gitleaks over each pushed ref's
  outgoing commits, excluding the destination's advertised old commit when
  available locally. New refs scan their whole history. Removed secrets and
  non-HEAD refs are still checked. Git runs it from the working tree. It does
  not run Semgrep or OSV-Scanner, and it makes no scanner-service requests.
- The full local gate (`npm run gate`, `gate/run.sh`) runs those structural
  scans, then gitleaks over `refs/remotes/origin/main..HEAD`, Semgrep
  `p/default` and OSV-Scanner's lockfile scan (`gate/security-scan.py semgrep`
  and `osv`). Semgrep and OSV-Scanner fail closed when semgrep.dev or
  api.osv.dev cannot be reached. Checkov stays out; cfn-lint already scans the
  CloudFormation templates under `config/aws`. Trivy stays excluded.
- `Security / security` runs required Semgrep and OSV, zizmor, cfn-lint and
  gitleaks over all history, so it covers everything a PR adds and every main
  push. It is CI's one gitleaks scan. `.github/workflows/ci.yml` does not run
  these scanners. `.github/workflows/security.yml` runs
  `python3 gate/security-scan.py ci`, which is the Semgrep and OSV scan together
  with the history and structural scans. Findings and scanner errors fail that
  check. It scans PRs and main with the same runner, read-only
  repository permission, full-SHA Actions and no AWS credentials. Dependabot
  PRs run it like every other PR. The repository ruleset requires it, so a
  failing check blocks the merge.

Pre-push log options are `--root --text --diff-merges=remerge --no-color --no-textconv`
plus the outgoing ref. CI's history scan and the full gate's range scan share
`--text --diff-merges=remerge --no-color --no-textconv`; CI adds `--all` and the
full gate names `refs/remotes/origin/main..HEAD`.

Every gitleaks scan uses the pinned release's default rules with inline
`gitleaks:allow` comments marking reviewed individual false positives.

Semgrep metrics and version checking are disabled. Rules are fetched from
`p/default`; that service-managed rule set can change independently of the
pinned CLI. Scanner findings and fatal errors fail the check. Semgrep's own
partial-parser warnings remain visible and are not a claim of complete syntax
coverage. The scanner does not support every Svelte/Astro construct. Generated
dependencies, exported notebooks and inert recipe evidence are outside the
Semgrep source scan, through the scanner's `--exclude` list. The scanner also
passes `--x-ignore-semgrepignore-files`, so Semgrep's built-in ignore list does
not skip `tests/` and `build/`, and no `.semgrepignore` file changes the scope.
Semgrep marks that flag internal and subject to change, so a Semgrep version bump
must confirm a planted finding under `tests/` is still reported.
Inline `nosemgrep` comments identify reviewed individual
audit false positives and explain the trusted data or fixture boundary.

This repository has CloudFormation but no CDK. cfn-lint applies; cdk-nag and
Checkov on `cdk.out` do not. Dependabot covers npm and full-SHA Actions with a
seven-day proposal cooldown. The repository-pinned npm also enforces
`min-release-age=7`; older system npm versions do not, so use the pinned runtime.
Socket installation is a separate human/account task. No GitHub
plan, app installation, ruleset, credential or infrastructure apply is changed.

## Installation and validation

Run `bash gate/setup-agent-environment.sh` once per clone. It points `core.hooksPath` at the
tracked `.git-hooks` directory, so Git runs both hooks straight from the working tree, and
installs the mise-pinned tools, including OSV. The pinned
Python scanners are resolved through the pinned uv's uvx on use. Missing tools, unavailable
scanner services and nonzero scanner exits block the relevant operation,
with no scanner-service skips.
Noninteractive Git clients need no shell setup either: both hooks ask mise for
this checkout's tools through `gate_use_mise_tools`
([pinned tools](development.md#pinned-tools)).

Run the complete security checks directly, with mise's tools on PATH, with:

```bash
python3 gate/security-scan.py ci
```

Passing source checks does not prove a security app is installed or a check is
required by GitHub rulesets.

## Dependency findings

Every OSV advisory blocks CI (`osv-scanner scan source --lockfile package-lock.json --all-vulns`).

The repository does not install the Vercel CLI. Production deploys through
Vercel's Git integration; build, tests and CI do not need the CLI. Removing that
optional development tool removes its vulnerable Zod 3, glob and minimatch
consumers rather than forcing incompatible transitive upgrades. The site's
runtime Zod dependency remains at 4.6.7.

The previous dated risk acceptances and Sandbox package-name exceptions are
retired. Operational Vercel CLI use requires a separately maintained CLI
outside this project's dependencies. It does not change the Git-based
deployment process.
