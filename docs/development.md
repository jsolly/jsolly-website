# Development and release

This repository owns its gate, setup, CI and deployment scripts. A separate
configuration repository, private package or global skill installation is not
required. Templates used during migration are examples, not an enforced upstream.

Prerequisites: Git, Bash >= 5 and Python >= 3.11. Install mise
on non-Linux hosts;
fresh Linux setup provisions a pinned, checksum-verified public mise binary in
`/usr/local/bin`, using noninteractive sudo only when needed. The repository's `.mise.toml`
owns its tool pins, Node included; `mise.lock` records each tool's download URL and checksum per
platform so installs need no GitHub API release lookup, which proxied cloud sessions refuse.
`.mise.toml` sets `locked = true`, so a tool missing from `mise.lock` fails `mise install` with "is
not in the lockfile" instead of falling back to that lookup. Locked installs work only on the
platforms in `lockfile_platforms` in `.mise.toml`; to add a host platform, add it there and rerun
`mise lock`. mise also applies `locked` to your global tools when `mise install` runs here, so any
global tool not recorded in your own `~/.config/mise/mise.lock` fails it, installed or not; add
`locked_scopes = ["project"]` under `[settings]` in your own `~/.config/mise/config.toml` to keep it
to project tools.
To bump a pin, edit `.mise.toml`, run `mise lock` and commit both files. After `mise lock` and before committing, delete the `provenance.slsa`
subtables under `tools.osv-scanner`: its registry entry names no signer, and mise refuses
them (seen with mise 2026.9.16 and 2026.10.14). Recheck the registry on each osv-scanner
bump; if it now names a signer, keep the subtables. Checksums and URLs still pin the download. On a fresh
checkout run:

```bash
bash gate/setup-agent-environment.sh
```

Setup points Git at the tracked `.git-hooks` ([Git hooks](#git-hooks)), provisions the pinned
tools and lockfile dependencies, and runs `npm run browser:install`, which is
Playwright's own `playwright install --only-shell chromium` for the headless shell
every browser test uses (skipped only when `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD` is set).
Setup uses no other download source and fails if any step fails. Where
`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD` switches downloads off outside CI and no headless
shell is installed, the local gate skips its built tests with a warning; CI always
installs Chromium and runs every suite.
Setup ends by printing mise's shims `export PATH=…` line for the
[pinned tools](#pinned-tools). Run it in each new shell, or activate mise in your
shell profile; setup also appends it to `$CLAUDE_ENV_FILE` when that is set.
Commits run only fast checks; run the full gate before pushing:

```bash
npm run gate
```

Use the repository's README and AGENTS.md for its build, test and deployment
commands. A missing prerequisite is a failed setup; report it rather than claiming
that the gate ran. No setup command deploys the application or infrastructure.

## Pinned tools

`.mise.toml` and `mise.lock` pin Node, uv, gitleaks, OSV-Scanner, actionlint and
ShellCheck. Setup runs `mise install --locked`, which verifies each download
against its `mise.lock` checksum, and prints mise's shims line
(`mise activate bash --shims`) for each new shell. Use the tools the normal mise
way: through its shims, an activated shell or `mise exec`.

Git clients and editors may run hooks with a PATH that lacks mise's shims, so
the hooks and `npm run gate` (`gate/run.sh`) call `gate_use_mise_tools` in
`gate/gate-lib.sh`. It loads this checkout's mise environment (`mise env`) and
fails loudly if a required tool is missing.

CI installs the same pins with `jdx/mise-action`, `add_shims_to_path: false` and
`cache: false`, clearing `MISE_GITHUB_TOKEN` right after install. `package.json`
keeps `engines.node`, which Vercel reads to choose its build and runtime Node.

## CI and local gate

CI runs one `ci` job on `ubuntu-24.04-arm` (`timeout-minutes: 20`) plus the
`security` workflow (`Security / security`). `actions/cache` keeps `~/.npm`
under a key hashed from `mise.lock` and `package-lock.json`.

The local gate (`npm run gate`, `gate/run.sh`) runs the security scans
(zizmor, cfn-lint, gitleaks range, Semgrep, OSV-Scanner), static checks (Biome,
yamllint, Knip, legacy redirects, recipe data, actionlint, markdownlint, types),
unit tests, `npm run build` (including the CSP suite), and `npm run test:built`.
When `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD` is explicitly set outside CI and no
Chromium headless shell is installed (some cloud agent sessions,
[Todoist 6j3qXFvGP5QhCRP5](https://app.todoist.com/app/task/6j3qXFvGP5QhCRP5)),
`gate/run.sh` warns and skips `test:built`; CI always installs Chromium and runs
every suite.

Static link and Markdown checks read HTML through parse5 instead of allocating
browser-like DOM windows. XML feeds use an XML parser. Browser scenarios launch Chromium via `tests/browser.mjs` with
`--host-resolver-rules` blocking external DNS.

The recipe browser suites separate control behavior from content enumeration.
Filter/navigation cases check independently expected totals, the initial batch,
and a later filtered batch. Complete recipe partitions and pagination stay in
the module/API suites; dedicated browser cases retain scrolling, button
pagination and focus/recovery. The filter/navigation suite blocks service
workers; offline/install/update suites exercise real workers separately.

The shared built-test server loads DOM and frontmatter parsers only when a
caller requests those readers. CI installs the pinned Chromium headless shell
used by every browser test and its OS dependencies, omitting the unused headed
Chromium download.

The CSP suite parses each built page once into immutable facts, retaining its
separate policy, script-byte/order and image checks. Maintenance and CMS fixture
builds each run the same suite against their own output. The PWA suite builds
isolated release snapshots with `setupRecipePwaFixture`.

## Hosted CI

`.github/workflows/ci.yml` runs one job (`ci`) that installs the locked `mise`
tools, `npm ci`, and Chromium headless shell, then runs the static checks,
types, unit tests, `npm run build` (including the CSP suite), `npm run test:built`,
and `npm run check:a11y:sample`. `.github/workflows/security.yml` runs the
required `security` check (`python3 gate/security-scan.py ci`).

## Git hooks

Setup sets this clone's `core.hooksPath` to the relative `.git-hooks`, so Git runs
each checkout's tracked `pre-commit` and `pre-push` straight from its working tree,
and every linked worktree runs its own. Setup also resets a worktree-scoped `core.hooksPath` (Claude desktop writes the
primary's value, made absolute, into each linked worktree) to `.git-hooks`. When
a linked worktree still runs the primary's hook,
`gate_enter_committing_tree` hands the run to that worktree's own hook. There is no
snapshot, digest or approval step: a change to the hooks, `gate/gate-lib.sh` or
`gate/security-scan.py` takes effect on the next commit or push. Any branch
can change them, so the local hooks catch mistakes early; the required CI checks
are the enforcement.
Git runs every hook file in `.git-hooks`, not only these two.

Pre-commit runs only fast checks, in a few seconds: staged gitleaks, Markdown
lint when Markdown is staged, Biome, YAML lint and
`gate/security-scan.py commit` (zizmor and cfn-lint). The slow steps (types,
Knip, unit tests, build, built and browser tests) run in the full
gate, `npm run gate` (`gate/run.sh`), before push, and in CI. That full gate
also runs Semgrep `p/default`, the OSV-Scanner lockfile scan and gitleaks over
`refs/remotes/origin/main..HEAD`. Both scanners fail closed when semgrep.dev or
api.osv.dev cannot be reached, so they stay off pre-commit and pre-push.
Pre-push runs only range gitleaks over outgoing commits.
Semgrep, OSV and full-history gitleaks remain required in `Security / security`,
without network probes or service skips. Checkov and Trivy stay out
([security scanning](security-scanning.md)).

Never check out or execute third-party/fork PR code in a trusted clone; review its
diff through GitHub.

## Review and integration

Work from fresh main on an isolated branch. Review the actual final diff for bugs,
secrets, security, tests and repository guidelines; use an independent reviewer
for substantial or sensitive changes. Run the required complete local gate before
pushing. Create a same-repository PR; use a draft while approval/work remains.
Merge only when the required CI validates the exact current head. Never push to
the default branch, weaken rulesets, bypass checks or use an admin merge. Optional
personal review skills may help, but they are not prerequisites for this flow.

The agent that opens a pull request owns it. It opens ready work as non-draft
and, right after the last of opening it, marking it ready, or pushing the final reviewed head, arms native squash auto-merge on the reviewed head
with its own session: `gh pr merge <n> --auto --squash --match-head-commit <sha>`
(dotagents `rules/pr-auto-merge.md`). GitHub merges once `ci` and `security`
pass on that head. The merge is attributed to the agent's account, so push
workflows, including CI and the accessibility audit, start normally. Hold a pull
request by converting it to a draft or running `gh pr merge --disable-auto`.
Dependabot pull requests are never armed unless John asks. Repository
auto-merge stays enabled. Rulesets are unchanged.

Preserve existing code-only Deploy, production-main-only Vercel and
`preview/`-branch-only Preview rules. Verify the intended deployment and
exact-release smoke when the repository requires them.

The repository does not install the Vercel CLI. Builds and releases use Astro
and Vercel's Git integration.

## Infrastructure and access

Repository setup installs public tools and trusted hooks only. Vercel owns app
deployment. The [retained migration backup stack](migration-backups.md) has its
own human-reviewed CloudFormation apply; Vercel never applies that infrastructure.
Agents do not apply that stack or broaden its grants. The
[client-error stack](client-errors.md) is applied the same way; it holds the one
runtime workload trust, Vercel production OIDC into a role that can only write
one CloudWatch log stream. There is no local AWS credential-isolation wrapper.
Separately authorized agent AWS reads use one native production `aws_mcp`
connection for `agent@jsolly.com`, AgentMcp, account `730335616323`. Keep AWS Core
knowledge tools, named human profiles, Vercel/PagesCMS credentials and retained
CloudFront/S3 media. Do not export OAuth credentials, add a second AWS MCP or use
a local AWS credential bridge.

USDA maintenance is human-operated through the [protected stdin procedure](recipes.md#usda-api-lookups).
Its scripts no longer resolve agent credentials or retrieve secret values.
Agents use public USDA records or human-supplied public caches. Source cleanup
does not retire installed helpers, cached sessions, saved cloud settings or live
IAM trust. Native acceptance and dependency closure own those later steps.

Repository instructions and access rules are maintained here. Personal home
configuration and optional global skills remain separate and are not installed,
removed or overwritten by repo setup.

## Website updates

Production pages embed the same full build SHA as `/release.json`. That endpoint
has `Cache-Control: no-store`. The shared notice validates the same-origin JSON
response, full SHA and final URL, with an eight-second timeout. Connected visible
tabs check at startup, on foreground/reconnect events (coalesced to one minute),
and at a five-minute interval with jitter. Failures back off up to thirty minutes;
hidden/offline tabs stop their timers and unload removes listeners.

A different SHA offers **Update and reload**. **Later** collapses the actions;
**Show update** reopens them. Dismissal belongs to that release, so a distinct
release announces again. A click rechecks the target; a newer target requires a
second choice. Actual dirty forms or cooking checks require confirmation, and
cancelling preserves the tab. No check automatically reloads a page. A reload
that still receives the old shell leaves a manual retry notice instead of looping.
Development, Previews and maintenance omit the notice.

Controlled recipe pages use the downloaded-snapshot workflow in
[recipe operations](recipes.md). Vercel cache purges do not invalidate those browser
snapshots. Runtime, fixtures and release tests are owned by this repository.

Vercel builds pin generated JavaScript entrypoints, inter-chunk imports,
stylesheets and CSS font/image references to their deployment with `?dpl=`.
The repository's static-only Astro integration supplies the native client asset
pin and Vite resource URLs. Its `astro:build:done` hook pins the static stylesheet links Astro currently
omits, preserving inline script bytes and hydration comments. Astro owns HTML
compression through `compressHTML: true`; portfolio heading ids are explicit
source attributes rather than a second HTML rewrite. The ordinary static builder, root routing middleware, browse
function and local `dist/` output retain their existing ownership.

Hosted builds fail when Skew Protection or the deployment ID is missing. Local
and ordinary CI builds remain unpinned. The recipe worker builder recognizes only
the current build's generated deployment pin; its digest-bound snapshots keep
pathname keys and include pinned transitive modules and CSS font resources.
Other query URLs remain outside that snapshot contract. A mixed deployment ID
in generated assets fails the worker build.

On October 26, 2026 the live website project had Skew Protection enabled with
Maximum Age = 12 hours and no cross-site allowed domains. That window starts at
deployment creation, not when a tab opens. Full document navigation and
`release.json` remain current, so explicit updates still reach the latest
release. Recipe clients additionally retain their verified downloaded snapshots.

### Vercel Previews

Previews build only for `preview/**` branches; [AGENTS.md → Deploy](../AGENTS.md#deploy) owns the rule and the procedure.
