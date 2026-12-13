# Development and release

This repository owns its hooks, scanner scripts, CI workflows, and deployment configuration. A separate configuration repository, private package, or global skill installation is not required.

## Prerequisites and setup

Prerequisites: Node 26 (`.nvmrc`), Git, Bash >= 5, `gitleaks` (for Git hooks), and `uv` (for local `check:yaml` or `check:semgrep`).

On a fresh checkout or worktree, run:

```bash
npm run worktree:init
```

`worktree:init` runs `npm ci` and points `core.hooksPath` at `.git-hooks`. Run `npm run browser:install` once when you need Playwright's Chromium headless shell for `npm run test:built` or `npm run check:a11y`. No setup command deploys the application or infrastructure.

`package.json` keeps `engines.node` (`26.x`), which Vercel reads to choose its build and runtime Node. GitHub Actions uses `actions/setup-node` with `node-version-file: .nvmrc` and `cache: npm`.

## Local checks and CI

Before pushing, run the repository checks locally:

```bash
npx --no-install biome ci . --error-on-warnings
npm run check:knip
npm run check:md
npm run check:ts
npm test
npm run build
npm run test:built
```

Hosted CI (`.github/workflows/ci.yml`) runs a single `ci` job on `ubuntu-24.04-arm` (`timeout-minutes: 30`) covering:

- Pinned `gitleaks` range scan (`refs/remotes/origin/main..HEAD` on PRs, `HEAD` on `main` pushes and manual dispatches).
- Path-scoped security checks: Semgrep `p/default` (`scripts/check-semgrep.mjs`), OSV-Scanner (`scripts/check-osv.sh`), `zizmor --online`, `npm run check:actions` (`scripts/check-actions.sh`: pinned `actionlint` + `shellcheck`), and `cfn-lint` for `config/aws/*/template.json`.
- Static checks and types: Biome, YAML lint, Knip, `redirects:check`, `recipes:check`, Markdown lint, and `check:ts`.
- Unit tests (`npm test`), production build + CSP verification (`npm run build`), built-output browser tests (`npm run test:built`), and sampled accessibility audit (`npm run check:a11y:sample`).

Static link and Markdown checks read HTML through parse5 instead of allocating browser-like DOM windows. XML feeds use an XML parser. Browser scenarios launch Chromium via `monitoring/loopback-browser.ts` with `--host-resolver-rules` blocking external DNS.

The recipe browser suites separate control behavior from content enumeration. Filter/navigation cases check independently expected totals, the initial batch, and a later filtered batch. Complete recipe partitions and pagination stay in the module/API suites; dedicated browser cases retain scrolling, button pagination, and focus/recovery. The filter/navigation suite blocks service workers; offline/install/update suites exercise real workers separately.

The shared built-test server loads DOM and frontmatter parsers only when a caller requests those readers. CI installs the pinned Chromium headless shell used by every browser test and its OS dependencies, omitting the unused headed Chromium download.

The CSP suite parses each built page once into immutable facts, retaining its separate policy, script-byte/order, and image checks. Maintenance and CMS fixture builds each run the same suite against their own output. The PWA suite builds isolated release snapshots with `setupRecipePwaFixture`.

## Git hooks

`npm run worktree:init` sets `core.hooksPath` to the relative `.git-hooks`, so Git runs each checkout's tracked `pre-commit` and `pre-push` straight from its working tree, and every linked worktree runs its own copy.

- **Pre-commit (`.git-hooks/pre-commit`)** runs staged `gitleaks`, Markdown lint when Markdown is staged, Biome, `check:ts`, and `npm test`. Docs-only commits stop after the staged checks. Slow network scanners stay off pre-commit.
- **Pre-push (`.git-hooks/pre-push`)** runs only `gitleaks` over each pushed ref's outgoing commit range.

Never check out or execute third-party/fork PR code in a trusted clone; review its diff through GitHub.

## Review and integration

Work from fresh `main` on an isolated branch. Review the actual final diff for bugs, secrets, security, tests, and repository guidelines; use an independent reviewer for substantial or sensitive changes. Run the local build, lint, type, and test checks before pushing. Create a same-repository PR; use a draft while approval/work remains. Merge only when required CI validates the exact current head. Never push to the default branch, weaken rulesets, bypass checks, or use an admin merge. Optional personal review skills may help, but they are not prerequisites for this flow.

The agent that opens a pull request owns it. It opens ready work as non-draft and arms native squash auto-merge on the reviewed head with its own session (`gh pr merge <n> --auto --squash --match-head-commit <sha>`), or squash-merges once required checks pass on that head. The merge is attributed to the agent's account, so push workflows, including CI and the accessibility audit, start normally. Hold a pull request by converting it to a draft or running `gh pr merge --disable-auto`. Dependabot pull requests are never armed unless John asks. Repository auto-merge stays enabled. Rulesets are unchanged.

Preserve existing code-only Deploy, production-main-only Vercel, and `preview/`-branch-only Preview rules. Verify the intended deployment and exact-release smoke when the repository requires them.

The repository does not install the Vercel CLI. Builds and releases use Astro and Vercel's Git integration.

## Infrastructure and access

Repository setup installs public tools and hooks only. Vercel owns app deployment. The [retained migration backup stack](migration-backups.md) has its own human-reviewed CloudFormation apply; Vercel never applies that infrastructure. Agents do not apply that stack or broaden its grants. The [client-error stack](client-errors.md) is applied the same way; it holds the one runtime workload trust, Vercel production OIDC into a role that can only write one CloudWatch log stream. There is no local AWS credential-isolation wrapper. Separately authorized agent AWS reads use one native production `aws_mcp` connection for `agent@jsolly.com`, AgentMcp, account `730335616323`. Keep AWS Core knowledge tools, named human profiles, Vercel/PagesCMS credentials, and retained CloudFront/S3 media. Do not export OAuth credentials, add a second AWS MCP, or use a local AWS credential bridge.

USDA maintenance is human-operated through the [protected stdin procedure](recipes.md#usda-api-lookups). Its scripts no longer resolve agent credentials or retrieve secret values. Agents use public USDA records or human-supplied public caches. Source cleanup does not retire installed helpers, cached sessions, saved cloud settings, or live IAM trust. Native acceptance and dependency closure own those later steps.

Repository instructions and access rules are maintained here. Personal home configuration and optional global skills remain separate and are not installed, removed, or overwritten by repo setup.

## Website updates

Production pages embed the same full build SHA as `/release.json`. The build takes it from the first release source its environment sets (`VERCEL_GIT_COMMIT_SHA`, then `GITHUB_SHA`, then the checkout's `git rev-parse HEAD`) and fails unless that value is a full lowercase SHA; a set but empty variable never falls through. That endpoint has `Cache-Control: no-store`. The shared notice validates the same-origin JSON response, full SHA, and final URL, with an eight-second timeout and a 4 KiB body limit. Connected visible tabs check at startup, on foreground/reconnect events (coalesced to one minute), and at a five-minute interval with jitter. Failures back off up to thirty minutes; hidden/offline tabs stop their timers and unload removes listeners.

A different SHA offers **Update and reload**. **Later** collapses the actions; **Show update** reopens them. Dismissal belongs to that release, so a distinct release announces again. A click rechecks the target; a newer target requires a second choice. Actual dirty forms or cooking checks require confirmation, and cancelling preserves the tab. No check automatically reloads a page. A reload that still receives the old shell leaves a manual retry notice instead of looping. Before reloading, each client records its attempt in `sessionStorage` as JSON `{"from": "<loaded SHA>", "target": "<offered SHA>"}`, under `website-update-site` for the shared notice and `website-update-recipes` for the recipe app. One release writes the record and the next reads it, so the keys and format are a cross-release contract. A record that is not that shape is reported and discarded. Development, Previews, and maintenance omit the notice.

Controlled recipe pages use the downloaded-snapshot workflow in [recipe operations](recipes.md). Vercel cache purges do not invalidate those browser snapshots. Runtime, fixtures, and release tests are owned by this repository.

Vercel builds pin generated JavaScript entrypoints, inter-chunk imports, stylesheets, and CSS font/image references to their deployment with `?dpl=`. The repository's static-only Astro integration supplies the native client asset pin and Vite resource URLs. Its `astro:build:done` hook pins the static stylesheet links Astro currently omits, preserving inline script bytes and hydration comments. Astro owns HTML compression through `compressHTML: true`; portfolio heading ids are explicit source attributes rather than a second HTML rewrite. The ordinary static builder, root routing middleware, browse function, and local `dist/` output retain their existing ownership.

Hosted builds (`VERCEL=1`) fail when Skew Protection or the deployment ID is missing, and any other `VERCEL` value fails too. Local and ordinary CI builds remain unpinned. The recipe worker builder recognizes only the current build's generated deployment pin; its digest-bound snapshots keep pathname keys and include pinned transitive modules and CSS font resources. Other query URLs remain outside that snapshot contract. A mixed deployment ID in generated assets fails the worker build.

On October 26, 2026 the live website project had Skew Protection enabled with Maximum Age = 12 hours and no cross-site allowed domains. That window starts at deployment creation, not when a tab opens. Full document navigation and `release.json` remain current, so explicit updates still reach the latest release. Recipe clients additionally retain their verified downloaded snapshots.

### Vercel Previews

Previews build only for `preview/**` branches; [AGENTS.md → Deploy](../AGENTS.md#deploy) owns the rule and the procedure.
