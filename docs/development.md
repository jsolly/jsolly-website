# Development and release

This repository owns its gate, setup, CI and deployment scripts. A separate
configuration repository, private package or global skill installation is not
required. Templates used during migration are examples, not an enforced upstream.

Prerequisites: Git, Bash >= 5, Python >= 3.11 and OpenSSL. The built smoke test
uses OpenSSL to generate a temporary localhost certificate for its real HTTPS
service-worker fixture; the certificate is deleted after the test. Install mise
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
them (seen with mise 2026.9.16 and 2026.10.14). A gate test enforces this. Recheck the registry
on each osv-scanner bump; if it now names a signer, keep the subtables and remove the guard test
(`TestMiseLock` in `tests/test-repo-hooks.py`). Checksums and URLs still pin the download. On a reviewed fresh
`origin/main` checkout run:

```bash
bash gate/setup-agent-environment.sh
```

Setup installs repo-owned hooks outside the working tree, provisions the pinned
tools and lockfile dependencies, and runs `npm run browser:install`, which is
Playwright's own `playwright install --only-shell chromium` for the headless shell
every browser test uses. Setup uses no other download source. Where the browser
download host is not reachable, as in some cloud agent sessions, the install
prints a message for the environment owner (provision the pinned browser or allow
the host) and setup continues with a warning. Where `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD`
switches downloads off, the local gate then skips its browser suites (below);
otherwise it fails until the browser is installed. When `PLAYWRIGHT_DOWNLOAD_HOST` or `PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST`
replaces Playwright's CDN, the message names that variable and the default host.
Setup ends by printing one `export PATH=…` line that puts the
[pinned tools](#pinned-tools) first. Run it in each new shell; setup also
appends it to `$CLAUDE_ENV_FILE` when that is set. Then run the full gate:

```bash
npm run gate
```

Use the repository's README and AGENTS.md for its build, test and deployment
commands. A missing prerequisite other than the browser is a failed setup; report
it rather than claiming that the gate ran. No setup command deploys the application or infrastructure.

Astro and Svelte use TypeScript 6's compiler API. `npm run check:ts` selects
TypeScript 7's CLI through the `@typescript/native` npm alias for compiler-only
projects. The script names that CLI path because both packages expose `tsc`.

## Pinned tools

`.mise.toml` and `mise.lock` pin Node, uv, gitleaks and OSV-Scanner. mise runs
only during repository setup. Every mise command that loads a config, a shim
included, writes `$MISE_STATE_DIR/tracked-configs`. Review fingerprints read
that state, so nothing after setup calls mise.

Setup runs `mise install --locked`, then asks `mise bin-paths` for each tool's
install directory. It checks that each directory holds the tool at its locked
version, and checks gitleaks against its pinned SHA-256 before it runs. It
writes the directories, one per line, to `<git common dir>/pinned-tools/<digest>`
through `gate_write_pinned_tools_record` in `gate/gate-lib.sh`, the record's
only writer. The digest is the SHA-256 of `.mise.toml` followed by `mise.lock`.
Every worktree of the clone shares the record, and a pin change needs setup again.

The pre-commit gate, the pre-push gitleaks scan, `gate/ci-prepare.sh` and the
scanners in `gate/security-scan.py` (commit, Cursor and CI phases) call
`gate_use_pinned_tools`. It puts the recorded directories first on PATH and
stops, naming the fix, when:

1. PATH holds a shims directory. Remove it from PATH. A shims directory is a
   `…/mise/shims` path, with any repeated or trailing slashes, or one reached
   through a link, `.` or `..`, or mise's own shims directory
   (`$MISE_DATA_DIR/shims`, else under `$XDG_DATA_HOME` or `~/.local/share`)
   under any name. An entry that starts with `~` is refused too: only Bash
   expands it, so it cannot be checked. Write it as an absolute path. Setup
   checks this before it runs anything from PATH, git included.
2. No record matches the current pins. Run setup.
3. The record names a shims directory, or a tool resolves outside the recorded
   directories. Run setup.
4. A tool reports a version other than the one `mise.lock` pins, or gitleaks'
   bytes are not the pinned release's. Run setup. The hash check takes
   `sha256sum` (or `shasum`) and `uname` from `/usr/bin`, `/bin`, `/usr/sbin`
   or `/sbin`, never from PATH, so ones planted beside a fake gitleaks in a
   recorded directory cannot pass it.

Where rerunning setup is not the fix, the caller sets `GATE_PINNED_FIX`:
setup itself, and in CI `gate/ci-prepare.sh` and the Security workflow's scan
step, which each name their job's install step.
Refusals 2 to 4 then end with that fix instead. A shims directory then gets
a fix that removes it from PATH and reruns, without setup's export line; a
`~` entry keeps its own fix.

npm scripts that run a pinned tool, such as `npm run test:python` and
`npm run check:yaml`, go through `bash gate/run-pinned.sh <tool>… -- <command>`.
It calls `gate_use_pinned_tools` for the named tools, so it stops with the same
fixes, then runs the command. The gate runs these scripts in private validation
trees, clones whose own Git directory holds no record. So the pre-commit gate
and `gate/ci-prepare.sh` export `GATE_PINNED_ROOT`, the checkout whose record
they just checked, and `gate/run-pinned.sh` reads that checkout's record and
`mise.lock`. It refuses, naming both checkouts, a `GATE_PINNED_ROOT` whose
`.mise.toml` and `mise.lock` differ from its own checkout's, so a stale value or
a partly staged pin change never runs another checkout's tools. Run by hand,
without it, the script reads its own checkout's.

CI installs the same pins with `jdx/mise-action`, `add_shims_to_path: false`
and `cache: false`; the action puts each tool's install directory on PATH. It
runs uncached because a restored tool cache is unverified: another run could
have written it, and nothing checks an install mise finds already there. The
step right after each install clears any `MISE_GITHUB_TOKEN` the action left
(defence in depth), before any later step runs repository scripts. mise-action
itself evaluates the checked-out `.mise.toml` while the job token is set (on a
fork PR, the fork's file), so a job that runs PR code never runs it with a write
scope or `id-token: write`. Only jobs that check out reviewed `main` commits may:
the Accessibility and Production smoke `report` jobs, which run only on `main`
(push, schedule or dispatch), check out that commit and need Node only for
their reporters. The next step runs `gate/check-mise-installs.sh` with the
same tools. It fails the job unless each tool resolves under mise's installs
directory at its `mise.lock` version, then records those directories through the
same writer, so CI's gate and scans run them through `gate_use_pinned_tools`
too. `gate/ci-secrets-scan.sh` scans before any tool is installed, so it
downloads gitleaks itself, at the linux-arm64 URL and checksum `mise.lock`
records, read with awk through `gate_locked_download`, into a temporary
directory it removes on exit. The locked version must be plain `x.y.z`, and the
URL must equal that version's official release URL, compared literally, so a
crafted lock entry cannot point the download at another repository. It checks
the archive with `/usr/bin/sha256sum --check`, never a hasher found on PATH, and
installs the extracted binary only once its bytes match the pinned linux-arm64
hash in `gate/gate-lib.sh`, so a relock alone cannot change the CI scanner. `package.json` keeps
`engines.node`, which Vercel reads to choose its build and runtime Node; it is
not a gate check, so a node major bump in `.mise.toml` changes it too. The
gitleaks release and binary hashes in `gate/gate-lib.sh` change with a gitleaks
bump as well. `gate/check-actions.sh` pins its own actionlint and ShellCheck
releases by version and SHA-256; they are not in `.mise.toml`.

## Test file timings

CI runs preparation, two built shards and the required aggregate `ci` on
Ubuntu 24.04 ARM runners. Built test files use four isolated fork workers per shard; pure unit tests use two workers to leave CPU for
types and build. Cases within a built file remain sequential. Measure the
whole workflow as well as each job and the local gate when comparing scheduling changes.

CI restores Node compilation caches and Vitest's file-duration metadata for the
same OS, architecture, Node major and dependency lock. Executable bytecode needs
a trusted producer: restoration and saving run only on `main` or same-repository
PRs authored by the repository owner. Other runs execute the complete gate with
fresh local caches. Node recompiles stale or corrupt entries; those checks do not
authenticate executable cache data.
Vitest uses previous durations only to order files, running every test again.
Each successful run saves a new cache snapshot. Cold runs still run the full gate.

`actions/cache` keeps `~/.npm` under a key hashed from `mise.lock` (which holds
Node's exact version) and `package-lock.json`; every workflow that caches npm uses
that one key, so they share one entry. Protected main reuse skips `npm ci` in
preparation, so that job skips the npm cache step too. Its post step would
otherwise save an empty `~/.npm` first, and every later job would restore that empty entry as a hit and never
replace it.

Build and built-test commands use separate directories below `NODE_COMPILE_CACHE`.
Private validation trees keep their caches in their own scratch directories.
The gate collects functional test results and counts, not V8 coverage profiles.
Disable compilation caching when separately collecting V8 coverage, as Node
documents reduced profiling precision for cached functions.

The full gate runs build → CSP → built tests in the original checkout. Its
`dist/`, `.recipe-browse/` and generated route manifest remain available to local
preview and deployment consumers. Static checks, types, unit/Python fixtures and
smoke contracts each run in a private validation tree while that build chain runs.
Each copy has independent Git metadata, the effective staged index, working-source
bytes and mutable dependency caches. Copies need full history, so a shallow
checkout fails before validation with the fix: `git fetch --unshallow origin`.
The scheduler rejects changes to HEAD, the
index or nonignored source files during validation. All commands and counted suites
must pass; failures retain diagnostics under the printed `jsolly-gate-*` directory.
In CI, `JSOLLY_INSTALL_BROWSER=1` installs the headless shell and its OS
dependencies alongside static checks, pure unit tests, types and build.
Smoke contracts and built browser tests wait for installation to succeed; built
tests also wait for the complete build and CSP suite. Installation failures fail
the gate. The real Chromium process-cleanup regression belongs to the built suite;
the unit suite retains detached-process and shutdown-race coverage. Local gates use the browser already provisioned by repository setup.
Before starting any check, a local gate runs `npm run browser:check`. A broken
Playwright installation fails the gate there. When only the pinned headless shell
is missing (exit code 3) and `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD` switches browser
downloads off (read as Playwright reads it: the variable or its npm config form, any
non-empty value but `false` or `0`), the local gate warns
and skips the smoke scenario contract and the built-output tests, the two suites
that launch it, and runs everything else. Without that variable a missing shell
still fails with the install command. The built suite is one counted suite, so its non-browser files are
skipped with it. This is temporary: Claude Duet cloud sessions point
`PLAYWRIGHT_DOWNLOAD_HOST` at a dead address, set `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`
and refuse Playwright's download hosts at their proxy, so they cannot provision a
browser. CI installs the browser and never skips; with `CI` set, a missing browser
still fails. A routine checks twice a month for browser support; remove the skip
when it lands ([Todoist 6j3qXFvGP5QhCRP5](https://app.todoist.com/app/task/6j3qXFvGP5QhCRP5)).
No previous passing result is accepted as current test evidence.

Static link and Markdown checks read HTML through parse5 instead of allocating
browser-like DOM windows. They preserve document recovery, base URLs, inert
templates, noscript descendants, namespaces and decoded attribute values. XML
feeds still use an XML parser. Browser scenarios retain Chromium.

CI enables `TEST_FILE_TIMINGS=1` for the complete gate. Each Vitest file emits
one `TIMING` JSON row with its suite, relative path, state and `wall_ms`.
The interval starts when the worker queues the file for collection and ends
after its tests and `afterAll` hooks. It includes imports and hooks, excludes
worker startup and environment preparation, and is not summed testcase time.
`collect_ms` and `tests_hooks_ms` expose Vitest's corresponding diagnostics.
Parallel file durations overlap; do not add them to estimate the gate duration.
The `test-file-timings-prepare` and per-shard timing artifacts retain JSONL rows;
preparation also records the checkout SHA/tree,
even when validation fails. Each runner writes its own file, including CSP
runs nested inside built tests. The gate suppresses successful step output,
so the artifact is the durable record.

To collect the same evidence locally from the repository root:

```bash
TEST_FILE_TIMINGS=1 TEST_FILE_TIMINGS_DIR=/tmp/jsolly-test-timings npm run gate
```

The directory accumulates reports across runs; use a fresh directory for each
comparison. Without `TEST_FILE_TIMINGS_DIR`, rows go only to stdout, useful for
direct suite commands. The optional reporter leaves the exact passing-test ledger
and failure checks unchanged. Preserve the artifacts before retiring a probe branch.

The recipe browser suites separate control behavior from content enumeration.
Filter/navigation cases check independently expected totals, the initial batch,
and a later filtered batch at phone and desktop widths. Complete recipe partitions
and pagination stay in the module/API suites; dedicated browser cases retain
scrolling, button pagination and focus/recovery. The filter/navigation suite blocks
service workers; offline/install/update suites exercise real workers separately.

The shared built-test server loads DOM and frontmatter parsers only when a
caller requests those readers. Browser-only files do not initialize unused
DOM windows or blog parser dependencies; the readers and assertions stay intact.

CI installs the pinned Chromium headless shell used by every browser test and
its OS dependencies. It omits the unused headed Chromium download.

The CSP suite parses each built page once into immutable facts, retaining its
separate policy, script-byte/order and image checks. Maintenance and CMS fixture
builds each run the same suite against their own output. PWA snapshot rebuild
checks belong to the install suite; every PWA file still builds real isolated
A/B/C snapshots. Each file calls `setupRecipePwaFixture` with the additional
deployment variants its cases use; unused full-site copies are not prepared.
Smoke contract cases run concurrently in one browser process, with Vitest's
five-case limit and a fresh context and private stubs per case. Built cases
remain sequential within each file.
PWA builds reuse immutable asset bytes and digests within one invocation. Each
rebuild reads fresh bytes, and every test file retains its independent A/B/C builds.
The update suite also checks that live API requests leave a stopped worker asleep
and that workers still install and serve offline data without static routing.

## Hosted preparation and built shards

Local `npm run gate` still runs every check and the entire counted built suite.
Hosted CI runs four jobs: preparation, two built-test shards, and the required
`ci` check. Preparation uses the same isolated scheduler for static checks,
types, units, Python fixtures, smoke contracts and build/CSP. Its shell enforces
the same Bash and Node checks. Chromium readiness still gates smoke contracts,
and the source/index fingerprint must stay unchanged.

Preparation records Vitest's complete built-file discovery and the source ledger.
It transfers only generated `dist/`, `.recipe-browse/` and the route manifest in
a compressed JSON bundle with source SHA/tree, run/attempt and file digests. Each
shard verifies that identity and every byte before restoring generated files into
its separate checkout. Symlinks, path escapes and source/dependency overlays fail.
Each job owns its dependencies, browser fixtures and mutable caches.

Shard runners provision their separate dependencies and the same Chromium/OS
support while preparation runs. A bounded read-only API waiter requires the unique
successful preparation job from this run/attempt, using the event head SHA (which
can differ from the PR merge checkout). Each runner then verifies preparation's
single authoritative full/reuse result against its checkout SHA/tree/run/attempt.
The existing artifact verifier remains the build-output boundary. A failed,
cancelled, skipped, ambiguous or stale preparation never starts tests. Protected
main reuse skips validation steps inside successful jobs that verified that result.

Both built shards retain four fork workers and every existing scenario/deadline.
The CI-only Vitest sequencer assigns all discovered files to the least-loaded
shard by measured file cost, then starts expensive files first. Cost hints in
`config/testing/built-file-costs.json` come from the initial four-job hosted run;
they affect scheduling only. New files receive a default cost and remain included.
The manifest and source ledger still determine complete coverage. Local full-gate
ordering remains Vitest's normal duration ordering.
The final `ci` job executes even when dependencies fail or cancel. It requires
successful preparation and both shards, matching identities, disjoint file sets
whose union exactly equals discovery, and actual passing assertions matching the
single built-suite ledger. Skipped, todo, missing, extra and duplicate evidence
fail. Only this successful aggregate publishes the protected `ci-tree-v1-ci`
proof. Main reuse requires the existing protected
identical-tree proof and explicitly names reused validation. No ruleset changes.

Measure the complete workflow through all jobs, not the aggregate's short runtime.
Report initial and restored-cache full runs separately, including runner wait.
Use **Re-run all jobs** for the whole workflow. Preparation-only or built-only
retries cannot produce a complete current-attempt result because every handoff
is attempt-bound.
Compilation/order cache keys are separate for preparation and each built shard;
the existing main/owner-only producer trust rule applies to every cache.

## Hook trust

The dispatcher lives in this clone's Git common directory, shared only by its
linked worktrees. It registers pre-commit and pre-push. The complete hook/library/setup/scanner
bundle must match current reviewed `origin/main`, or a deliberately approved exact
bundle digest. Missing files, symlinks, unreviewed modes and a foreign origin fail
closed. For pre-commit and Cursor the dispatcher executes a verified snapshot, then
runs quality scripts in the committing checkout. Pre-push runs only range gitleaks from the installed snapshot's dispatcher and
library without re-verifying it on each push; it never runs branch files.
Semgrep and OSV remain required in `Security / security`, without network probes
or service skips ([security scanning](security-scanning.md)). Re-run reviewed setup after changing tool setup on main.

This is hook-registration integrity, not a sandbox. Never check out or execute
third-party/fork PR code in a trusted clone; review its diff through GitHub. Do not
run its npm lifecycle or setup scripts. Use a separate disposable environment when
execution of untrusted code has been explicitly authorized.

After independent semantic/security review of your own gate change, get its exact
digest with `bash gate/repo-python.sh gate/repo-hooks.py digest`. Use the installed snapshot's
`approve --root <absolute-repo-root> --digest <reviewed-digest>` command, with actual
values, to approve only those bytes; never approve a fork's bundle. Approvals are
repo-local. Revoke explicit approvals with `git config --local --unset-all
repo.trustedGateBundle`; current reviewed main remains trusted. Changing origin
invalidates the bundle identity. No environment variable selects another library.

The authoritative identity manifest is `config/agents/repository.json`. Current
checkouts refuse a retired root `.repo-independent.json`, including dangling links.
An installed snapshot from before this relocation needs the explicit upgrade flow.
After reviewing the complete candidate hook bundle, run from its repository root:

```bash
digest="$(bash gate/repo-python.sh gate/repo-hooks.py digest)" &&
  bash gate/repo-python.sh gate/repo-hooks.py approve-upgrade --digest "$digest" &&
  bash gate/repo-python.sh gate/repo-hooks.py install &&
  bash gate/repo-python.sh gate/repo-hooks.py verify
```

The upgrade reauthorizes the exact old installed snapshot against protected
`origin/main` or an existing repo-local approval, verifies its origin, files, modes,
digest and dispatcher, then approves only the reviewed new digest. It does not
trust an old manifest in the candidate checkout. Once reviewed main has the new
layout, ordinary setup installs it directly, including over a valid old snapshot.
Older checkouts must merge the reviewed migration before rerunning setup.

The trust helpers, setup and scanner later moved from `scripts/` to `gate/`.
Current code still verifies a snapshot installed before that move, so `verify`
reports it as stale rather than unknown. That snapshot's own `approve` cannot read
the new manifest. Until the upgrade, its dispatcher refuses commits in a `gate/`
checkout, and Cursor's shell hook refuses commands. `approve-upgrade` does not
apply, because the snapshot already uses the current manifest format. Once the
move is on `origin/main`, ordinary setup on a fresh main checkout installs the new
layout without approval.

Before that, for example to commit the move itself, review the complete candidate
bundle and record its digest. From that checkout's repository root, print the
digest of the bytes on disk and confirm it is exactly the reviewed digest:

```bash
bash gate/repo-python.sh gate/repo-hooks.py digest --root <absolute-repo-root>
```

Then approve that reviewed digest, typed as the literal reviewed value, and rerun
setup:

```bash
bash gate/repo-python.sh gate/repo-hooks.py approve \
  --root <absolute-repo-root> --digest <reviewed-digest> &&
  bash gate/setup-agent-environment.sh
```

The upgrade installs the `gate/` snapshot for the whole clone, because
`core.hooksPath` lives in the shared Git common directory. Every other checkout
or linked worktree still on the `scripts/` layout, including main until it pulls
the merged move, then cannot commit, and Cursor's hook refuses its commands. Merge
or pull the reviewed move into that checkout to recover.

Current code never trusts a `scripts/` layout manifest in a working tree or on
`origin/main`; it accepts that allowlist only for an installed snapshot.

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
`preview/`-branch-only Preview rules. Never push a `preview/` branch merely to
validate this migration. Verify the
intended deployment and exact-release smoke when the repository requires them.

The repository does not install the Vercel CLI. Builds and releases use Astro
and Vercel's Git integration. Human-only operational commands such as the legacy
cutover's `vercel-curl` transport require a separately maintained CLI.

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
deployment creation, not when a tab opens. Do not claim availability after that
window or retroactive protection for a client that loaded an older unpinned
release. Full document navigation and `release.json` remain current, so explicit
updates still reach the latest release. Mutable public media and arbitrary
application fetches are outside the generated-asset pinning contract. Recipe
clients additionally retain their verified downloaded snapshots.

Local browser fixtures build two different pinned releases. They exercise an
old document's previously unloaded JavaScript and stylesheet after replacement,
with a missing/different unpinned negative control, and real offline recipe
installation, save and reopening. These fixtures prove compiler/client/worker
behavior; production acceptance separately requires a cold same-origin old
module request returning original bytes while a newer deployment is current.
Record its age, exact hashes and a distinguishable B/unpinned control. A passing
build, deployment metadata or two identical asset bodies cannot establish that
provider result.

After a pinned production release, run `node monitoring/asset-retention-probe.mjs capture`
with a new absolute JSON evidence path as its second argument. The command uses
GET requests on the fixed production origin and refuses an existing output file.
It records actual About-page module and stylesheet URLs, SHA-256 hashes, sizes,
release identity and deployment pin. Keep this evidence outside the repository.
Record deployment creation time separately from Vercel; capture time does not
start or extend the project's 12-hour protection window.

After another meaningful, reviewed release becomes current, run the same command
with `verify` and the original evidence path. It requires a different current
release, exact retained bytes, stable release identity during verification and a
missing or byte-distinct unpinned module control. The JSON result records the
control's actual status and hash when present. This is HTTP availability evidence.
Complete acceptance with a fresh same-origin browser, service workers and browser
cache disabled, importing the recorded old component after the replacement.
Verify the module loaded over the network, returned the recorded bytes, and
produced no import or console error. Do not count HTTP verification alone as
browser execution, or two identical asset bodies as cross-deployment routing.

The gate's built browser tests serve distinct releases A, B and C at one origin.
They exercise first installation, explicit multi-tab activation, postponement and
reopening, dirty cooking confirmation, third-release races, invalid metadata,
timeouts, stale reloads, and hidden/offline polling. The recipe suite also uses
the actual previously deployed worker source as an inert fixture, checking old
mutable data and A-only deferred assets after B activation. A previously deployed
shell without this detector still needs one initial close-and-reopen cycle.

Acceptance evidence must distinguish executed browser cases from source review:
first install, two-tab update, delayed/failed install, offline application, old
assets/data, user-work confirmation, accessibility at both viewports/themes,
dismissal/C, metadata failures, request ordering, lifecycle races, retry recovery,
polling cleanup, rollback/scope isolation, and prior-client migration. Authentication
is absent on this public site. Do not infer full coverage from a fresh B visit.

Large workflow shell bodies live in `gate/ci-secrets-scan.sh`,
`gate/ci-prepare.sh` and `gate/ci-verified-tree.sh`.
The pinned ShellCheck checks these files directly, and actionlint retains every
workflow and remaining inline-script check. This avoids the pinned release's
[macOS stdin deadlock](https://github.com/rhysd/actionlint/issues/650).

The John-only `vercel-curl` transport in
`monitoring/verify-blogthedata-cutover.mjs` resolves a separately maintained
`vercel` executable from PATH. It runs from an empty temporary directory.
Agents never run the cutover verifier's Vercel transport.

### Vercel Previews

Previews build only for `preview/**` branches; [AGENTS.md → Deploy](../AGENTS.md#deploy) owns the rule and the procedure.
