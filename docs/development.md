# Development and release

This repository owns its hook, lint scripts, CI workflows, and deployment configuration. A separate configuration repository, private package, or global skill installation is not required.

## Prerequisites and setup

Prerequisites: Node 26 (`.nvmrc`), Git, Bash >= 5, `curl`, `tar`, `sha256sum` or `shasum` (for local `check:actions`), and `uv` (for local `check:yaml`).

On a fresh checkout or worktree, run:

```bash
npm run worktree:init
```

`worktree:init` runs `npm ci` and points `core.hooksPath` at `.git-hooks`. Run `npm run browser:install` once when you need Playwright's Chromium headless shell for `npm test` or `npm run check:a11y`. No setup command deploys the application or infrastructure.

`package.json` keeps `engines.node` (`26.x`), which Vercel reads to choose its build and runtime Node. GitHub Actions uses `actions/setup-node` with `node-version-file: .nvmrc` and `cache: npm`.

## Local checks and CI

Before pushing, run the repository checks locally:

```bash
npx --no-install biome ci . --error-on-warnings
npm run check:knip
npm run check:md
npm run check:ts
npm run build
npm test
```

`npm test` runs the browser end-to-end scenarios in `tests/` (one folder per site area) against the `dist/` the build just wrote.

Hosted CI (`.github/workflows/ci.yml`) runs a single `ci` job on `ubuntu-24.04-arm` (`timeout-minutes: 30`) covering:

- Path-scoped lint: `npm run check:actions` (`scripts/check-actions.sh`: pinned `actionlint` + `shellcheck`) and `cfn-lint` for `config/aws/*/template.json`.
- Static checks and types: Biome, YAML lint, Knip, `redirects:check`, `recipes:check`, `recipes:audit`, Markdown lint, and `check:ts`.
- The production build (`npm run build` with Vercel's production settings, whose `astro build` ends with the `build/checks/` link, feed, draft, sitemap, agent-discovery and structured-data checks), the browser end-to-end scenarios (`npm test`), and the sampled accessibility audit (`npm run check:a11y`).

Browser scenarios launch Chromium via `monitoring/loopback-browser.ts` with `--host-resolver-rules` blocking external DNS.

The recipe browser suites check what a visitor sees: filtered totals against expectations from `recipes.json`, the first batch, scrolling and button pagination, and focus. The offline, install and update suites exercise the real recipe worker.

CI installs the pinned Chromium headless shell used by every browser test with `npm run browser:install`, which omits the unused headed Chromium and installs no system packages: GitHub's runner image already has the libraries Chromium loads. On a bare Linux machine, where Playwright stops at launch and names the missing ones, run `npx --no-install playwright install-deps chromium` once.

The CSP suite (`tests/security/content-security-policy.test.ts`) opens each page AGENTS.md lists in Chromium under the served header policy and fails on any `securitypolicyviolation`. The offline-app suite builds isolated release snapshots with `openRecipePwaFixture`.

## Production sanity artifacts

`runSanity` (`monitoring/production-sanity.ts`) writes every run's diagnostics to the directory it is given, whether the run passes or fails:

- `receipt.json`: the request, the observations, the errors and the verdict.
- `page.png` and `trace.zip`: the worker-blocked context's last screenshot and Playwright trace.
- `service-worker.png` and `service-worker-trace.zip`: the same for the worker-enabled context.

The Production sanity workflow uploads `production-sanity-artifacts/` after every run. `tests/sanity/sanity-on-built-site.test.ts` writes to the gitignored `test-results/production-sanity-built/`, keeps it only when the test fails, names it in the failure, and in CI the `ci` job uploads it as the `production-sanity-built` artifact for seven days. It holds the built site's content and the loopback test server's URLs, and no credentials.

## Git hooks

`npm run worktree:init` sets `core.hooksPath` to the relative `.git-hooks`, so Git runs each checkout's tracked `pre-commit` straight from its working tree, and every linked worktree runs its own copy.

- **Pre-commit (`.git-hooks/pre-commit`)** runs Markdown lint when Markdown is staged, Biome and `check:ts`. Docs-only commits stop after Markdown lint. The browser suite, which needs a build, stays off pre-commit.

There is no pre-push hook. GitHub push protection blocks known secret patterns, and Dependabot alerts and security updates cover vulnerable dependencies; both are repository settings.

Never check out or execute third-party/fork PR code in a trusted clone; review its diff through GitHub.

## Review and integration

Work from fresh `main` on an isolated branch. Review the actual final diff for bugs, secrets, security, tests, and repository guidelines; use an independent reviewer for substantial or sensitive changes. Run the local build, lint, type, and test checks before pushing. Create a same-repository PR; use a draft while approval/work remains. Merge only when required CI validates the exact current head. Never push to the default branch, weaken rulesets, bypass checks, or use an admin merge. Optional personal review skills may help, but they are not prerequisites for this flow.

The agent that opens a pull request owns it. It opens ready work as non-draft and arms native squash auto-merge on the reviewed head with its own session (`gh pr merge <n> --auto --squash --match-head-commit <sha>`), or squash-merges once required checks pass on that head. The merge is attributed to the agent's account, so push workflows, such as CI, start normally. Hold a pull request by converting it to a draft or running `gh pr merge --disable-auto`. Dependabot PRs auto-merge once `ci` passes (`.github/workflows/dependabot-auto-merge.yml`); agents still don't rebase or re-run them by hand: that saves CI minutes. Repository auto-merge stays enabled. Rulesets are unchanged.

Preserve existing code-only Deploy, production-main-only Vercel, and `preview/`-branch-only Preview rules. Verify the intended deployment and exact-release sanity check when the repository requires them.

The repository does not install the Vercel CLI. Builds and releases use Astro and Vercel's Git integration.

## Infrastructure and access

Repository setup installs public tools and hooks only. Vercel owns app deployment. The [retained migration backup stack](migration-backups.md) has its own human-reviewed CloudFormation apply; Vercel never applies that infrastructure. Agents do not apply that stack or broaden its grants. The [client-error stack](client-errors.md) is applied the same way; it holds the one runtime workload trust, Vercel production OIDC into a role that can only write one CloudWatch log stream. There is no local AWS credential-isolation wrapper. Separately authorized agent AWS reads use one native production `aws_mcp` connection for `agent@jsolly.com`, AgentMcp, account `730335616323`. Keep AWS Core knowledge tools, named human profiles, Vercel/PagesCMS credentials, and retained CloudFront/S3 media. Do not export OAuth credentials, add a second AWS MCP, or use a local AWS credential bridge.

USDA maintenance is human-operated through the [protected stdin procedure](recipes.md#usda-api-lookups). Its scripts no longer resolve agent credentials or retrieve secret values. Agents use public USDA records or human-supplied public caches. Source cleanup does not retire installed helpers, cached sessions, saved cloud settings, or live IAM trust. Native acceptance and dependency closure own those later steps.

Repository instructions and access rules are maintained here. Personal home configuration and optional global skills remain separate and are not installed, removed, or overwritten by repo setup.

## Website updates

Production pages embed the same full build SHA as `/release.json`. The build takes it from the first release source its environment sets (`VERCEL_GIT_COMMIT_SHA`, then `GITHUB_SHA`, then the checkout's `git rev-parse HEAD`) and fails unless that value is a full lowercase SHA; a set but empty variable never falls through. That endpoint has `Cache-Control: no-store`. The shared notice and the recipe app share one watcher (`src/lib/website-update.ts`); the notice (`src/lib/site-update-notice.ts`) requires a successful, unredirected, same-origin JSON response whose `sha` is a full SHA, with an eight-second timeout, and logs any other answer. Connected visible tabs check at startup, on foreground/reconnect events (coalesced to one minute), and at a five-minute interval with jitter. Failures back off up to thirty minutes; hidden/offline tabs stop their timers and unload removes listeners.

A different SHA offers **Update and reload**. **Later** collapses the actions; **Show update** reopens them. Dismissal belongs to that release, so a distinct release announces again. A click rechecks the target; a newer target requires a second choice. Actual dirty forms or cooking checks require confirmation, and cancelling preserves the tab. No check automatically reloads a page. A reload that still receives the old shell leaves a manual retry notice instead of looping. Before reloading, each client records its attempt in `sessionStorage` as JSON `{"from": "<loaded SHA>", "target": "<offered SHA>"}`, under `website-update-site` for the shared notice and `website-update-recipes` for the recipe app. One release writes the record and the next reads it, so the keys and format are a cross-release contract. A record that is not that shape is reported and discarded. Development, Previews, and maintenance omit the notice.

Controlled recipe pages use the downloaded-snapshot workflow in [recipe operations](recipes.md). Vercel cache purges do not invalidate those browser snapshots. Runtime, fixtures, and release tests are owned by this repository.

Vercel builds pin generated JavaScript entrypoints, inter-chunk imports, stylesheets, and CSS font/image references to their deployment with `?dpl=`. The repository's static-only Astro integration supplies the native client asset pin, which Astro also puts on the scripts in Vite's preload tables, and pins the other Vite resource URLs itself. Its `astro:build:done` hook pins the static stylesheet links Astro currently omits, preserving inline script bytes and hydration comments. The deployment ID also goes into every chunk's hash: a chunk's pinned imports differ in each deployment, and the recipe worker keeps files by pathname, so a chunk that kept its name would come from an earlier release's snapshot and load a second Svelte beside the page's own. Astro owns HTML compression through `compressHTML: true`; portfolio heading ids are explicit source attributes rather than a second HTML rewrite. The ordinary static builder, root routing middleware, browse function, and local `dist/` output retain their existing ownership.

Hosted builds (`VERCEL` set) fail when Skew Protection or the deployment ID is missing. Local builds remain unpinned. CI builds with the same settings and a made-up deployment ID (`dpl_ci`), so a change that breaks only the pinned build fails before it merges, and the browser scenarios run against pinned assets. The recipe worker builder recognizes only the current build's generated deployment pin; its digest-bound snapshots keep pathname keys and include pinned transitive modules and CSS font resources. Other query URLs remain outside that snapshot contract. A mixed deployment ID in generated assets fails the worker build.

On October 26, 2026 the live website project had Skew Protection enabled with Maximum Age = 12 hours and no cross-site allowed domains. That window starts at deployment creation, not when a tab opens. Full document navigation and `release.json` remain current, so explicit updates still reach the latest release. Recipe clients additionally retain their verified downloaded snapshots.

### Vercel Previews

Previews build only for `preview/**` branches; [AGENTS.md → Deploy](../AGENTS.md#deploy) owns the rule and the procedure.
