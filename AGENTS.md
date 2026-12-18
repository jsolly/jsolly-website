## Ship

Ship profile: `vercel-static`

**Integration: branch → reviewed PR → merge on green `CI / ci`.** The agent that opens a pull request owns it: it opens ready work as non-draft and arms native squash auto-merge on the reviewed head with its own session (`gh pr merge <n> --auto --squash --match-head-commit <sha>`, per dotagents `rules/pr-auto-merge.md`), and GitHub merges it once `ci` passes. The merge is attributed to the agent's account, so push workflows start normally. Hold one by converting it to a draft or running `gh pr merge --disable-auto`. Follow [local release instructions](docs/development.md). Agents never push to `main`, change rulesets, or admin-merge.

Production URL: <https://www.jsolly.com>

Production verification follows Vercel READY and the public navigation, blog, recipe and Markdown sanity check. `/release.json` records the build SHA; sanity rejects stale or malformed live release identity before scenario interactions.

After the ordinary worker-blocked scenario succeeds, a fresh worker-enabled context verifies that `/recipes/service-worker.js` activates at scope `/recipes/` and controls the recipe page after reload. This proves production installation and control; installed-app offline behavior remains separate evidence.

Local checks before push: `npx --no-install biome ci . --error-on-warnings`, `npm run check:knip`, `npm run check:ts`, `npm run build`, and `npm test` (the browser suite, against that build).

## Purpose

Personal website at [jsolly.com](https://www.jsolly.com), one Astro static site with three parts:

- **Portfolio:** the content pages `index`, `about`, `contact`, `privacy` and `terms`, each with a Markdown variant for agents, plus the `404` and `500` error pages, which have none.
- **Blog** under `/blog/`: posts and categories edited with PagesCMS (`docs/publishing.md`), with search and RSS and Atom feeds.
- **Recipes** under `/recipes/`: a recipe library that is also an offline app (`docs/recipes.md`).

The blog and recipes migrated from blogthedata.com. The [source repository](https://github.com/jsolly/awesome-blog) is archived. The old hosts run the redirect-only project in `legacy/blogthedata/`; permanent deployment, monitoring and recovery facts are in [docs/legacy-redirects.md](docs/legacy-redirects.md). The completed plan remains in Git history.

## Stack

Astro 7 with Svelte 5 islands, TypeScript and Node pinned in `.nvmrc`; Tailwind CSS 4 (via `@tailwindcss/vite`) and shadcn-svelte parts on bits-ui; Biome 2 for lint and format; `@astrojs/sitemap`; Inter and Poppins via `@fontsource`. The blog renders Markdown with the satteri processor and Prism, sanitizes article HTML with `sanitize-html` and searches with MiniSearch indexes prepared at build time. Tests use Vitest and Playwright (Chromium); the build reads its output with jsdom. Vercel hosts the static output plus `middleware.ts`; PagesCMS edits the blog content.

## Repository layout

Besides `config/` (AWS/security manifests) and `api/` (Vercel functions), repository tooling and tests live in five top-level directories and one component folder:

- `build/`: the custom build steps (static-asset pinning, Markdown siblings, the recipe service worker, the build checks), plus the site-file and blogthedata redirect parsers that `monitoring/` and the browser tests reuse, and `ts-sources.ts`, the resolver a plain Node command preloads to run `src/` modules from source (Code layout in Conventions). `astro build` itself runs elsewhere.
- `build/checks/`: the checks a finished build must pass. The `builtSiteChecks` integration, registered last in `astro.config.ts`, runs them (`index.ts`) in astro build's final `astro:build:done` hook, so a failure fails `astro build` itself, in CI and on Vercel. Each reads the output directory and the source data, with no browser or network, in about two seconds: old blogthedata.com 301 targets and fragment ids land (`legacy-links.ts`), internal links and `#fragments` resolve (`internal-links.ts`), feeds keep their J8 ids (`feeds.ts`), drafts ship nothing (`drafts.ts`), the sitemap lists every indexable page with each post's `updated` as `lastmod` (`sitemap.ts`), agents can find and read every page (`agent-discovery.ts`: the Context7 meta tag and opening note on every page, the route manifest matching the built pages, a Markdown answer for every route with each sibling ending in the Search section, and `llms.txt` stating the `constants.ts` descriptions and naming only served paths), and the JSON-LD matches the source (`structured-data.ts`: every block parses and its jsolly.com URLs and `@id` references resolve; each published post's BlogPosting and each published recipe's Recipe match its frontmatter or `recipes.json`; each BreadcrumbList matches the visible trail). A maintenance build skips them.
- `scripts/`: `check-actions.sh`, the pinned `actionlint` + `shellcheck` workflow lint.
- `monitoring/`: the production sanity check, accessibility audits, blogthedata redirect verifier, and the loopback-only Chromium launcher `monitoring/loopback-browser.ts` that the audits and browser suites share.
- `tests/`: the scenario tests (today all in the browser) in one folder per site area (see [Tests](#tests)).
- `src/components/recipes/tools/`: the recipe command-line tools (see [Recipes](#recipes)).

## Frontend stack

Astro owns static pages; Svelte + shadcn-svelte owns interactive product UI.
Use the installed generated controls for new or replaced standard controls,
with accessible labels and keyboard operation. Navigation uses a hydrated Svelte island and the
hero/contact calls to action use server-rendered Button anchors. Preserve
native link semantics, first-party assets, the portfolio palette and focus.
`components.json` configures the pinned local CLI and existing Tailwind styles.
Reuse `src/lib/components/ui`; import defining component files directly.

Portfolio, blog and recipes share `SiteShell.astro`, the portfolio header/footer
and semantic theme. Blog categories use the installed Collapsible and Button
parts, with expanded category links in the no-JavaScript render. Load-more,
article printing, share actions and back navigation use installed Button controls;
the heading-link copy script retains stable article fragments. Without JavaScript,
the archive link replaces load-more and the shared mobile navigation stays visible.

New blog and recipe controls use shadcn-svelte. The recipe pages already use shadcn-svelte's bits-ui parts (`dialog*`, `collapsible*`, `checkbox`, `native-select`, `popover*` in `src/lib/components/ui/`). Native `<details>`, checkboxes and a share link are the server-rendered no-JavaScript fallback. The recipe library enhances controls with JavaScript. Without it, native GET forms submit filters, search and shuffle to the Node browse function through the collection URL. Plain visits render six summaries; submitted results use native controls and no-store responses. Online browsing loads one release-named static summary library; filtering, search, shuffle and further card batches then run locally. Native no-JavaScript forms retain the no-store browse function and use the same build artifact. a card's full recipe and calculation references load only when it, or its whole collection through Print all meals or Print all smoothies, is printed, and recipe pages embed their own. Offline browsing uses explicitly opened or individually printed saved recipes.

The personal `/shadcn-svelte` skill is optional. Preserve focus behavior and
follow Local UI verification below.

## Dependencies / Assets

**No CDN for app assets.** Runtime CSS/JS (and app fonts) come from npm, local files, or same-origin build output. Do not load jsDelivr, unpkg, cdnjs, or similar CDNs at runtime.

## Commands

```bash
npm run dev                 # Astro dev server (localhost:4321)
npm run build               # validate blog media (build/check-blog-media.ts), then astro build (pins hosted stylesheet links, then writes the static Markdown siblings and the route manifest, then runs the build checks in build/checks/) + recipe service worker (build/recipes/pwa-build.ts)
npm run build:maintenance   # MAINTENANCE_MODE=true npm run build (renders Maintenance.astro)
npm run preview             # Preview the production build locally
npm run worktree:init       # npm ci + configure core.hooksPath to .git-hooks
npm run browser:install     # Playwright's install of the pinned Chromium headless shell (docs/development.md)
npm run check:fix           # biome check --write
npm run check:ts            # astro check + svelte-check + tsc -p tsconfig.node.json for Node-run and test TS + tsc -p tsconfig.worker.json for the recipe service worker (errors only)
npm run check:knip          # dead-code and unused export check
npm run check:actions       # pinned actionlint + shellcheck over .github/workflows/
npm run fix                 # check:fix + check:ts (combined)
npm test                    # scenario tests (today all in the browser): tests/**/*.test.ts against dist/ (run after build)
npm run sanity:production   # the production sanity check itself, against the pinned production URL
npm run redirects:write     # regenerate legacy/blogthedata/vercel.json from url-map.json
npm run redirects:check     # fail when legacy/blogthedata/vercel.json differs from what url-map.json generates
npm run recipes:sync        # regenerate public/recipes/data/recipe-library.{json,md} from recipes.json
npm run recipes:check       # fail when public/recipes/data differs from what recipes.json generates
npm run recipes:audit       # fail on a stale docs/recipe-units-audit.json or a recipe portion that fails the fat or 4/4/9 energy screen
npm run check:a11y          # axe audit of one page per template (monitoring/constants.ts) at 1280 and 390 px (after build; docs/accessibility.md)
```

## Tests

Every test is a scenario test: it names a behavior a visitor, an agent or the production sanity check would notice, and it fails if that behavior breaks. A scenario is not necessarily a browser test: enter at the cheapest real point that exercises the behavior. Here nearly every behavior is what a visitor sees, so today every scenario serves the built site and drives Chromium; tricky logic a visitor can't see quickly may enter at the function its caller uses, named for what the caller sees. There are no tests of internal helpers, built output or build time; a check of the build or the data is not a scenario and does not belong in `tests/`: a check of the built output belongs in `build/checks/`, and a data rule in the schema or loader that the build runs. Vitest runs via root `vitest.config.ts`, selected by `TEST_SUITE` (an unknown name fails): `e2e` (`npm test`: every `tests/**/*.test.ts` but the one below, after `npm run build`), `production` (`npm run sanity:production`: `tests/sanity/sanity-on-live-site.test.ts` against the live site). `e2e` runs at most four files at once and `production` one, never more than the CPUs the machine gives it (`os.availableParallelism()`), because each browser file runs Chromium.

- Folders by area: `blog/`, `recipes/`, `redirects/` (old blogthedata.com links: the recipe fragments and the kill-switch workers), `releases/` (a new release reaching an open site and the installed recipe app), `security/` (the Content Security Policy), `site/` (hydration, navigation, browser error reporting, missing pages and the Markdown an agent gets for a page), `sanity/` (the production sanity check on the built and the live site). Each test file covers one functional area (`load-more.test.ts`, `offline-app.test.ts`), never a setting such as "without JavaScript", and each test name says what a person can do or a caller sees: "A visitor can …", "A keyboard user can …", "An agent …".
- A test file holds only its scenarios, their suite wiring and the constants the scenarios read; every function they call (page openers, readers, waiters, probes, harness builders) lives in a helpers module. Each area folder has one, `<area>.helpers.ts`, for what only that area uses; `recipes/` also has `offline-app.helpers.ts`. A helper about one subject lives in that subject's folder, and other areas import it from there (`releases/` uses the recipe app helpers, `redirects/` and `security/` the recipe page waiters). `tests/helpers/` holds only what two or more areas use: `fixtures.ts` (below), `browser.ts` (collects page errors, waits for hydration, stubs every off-origin request), `built-site.ts` (`DIST` and the release its `release.json` records) and `deployment.ts` (the local Vercel deployment).
- Browser scenarios take the served site and Chromium as fixtures, never from their own setup hooks: `it` from `tests/helpers/fixtures.ts` gives each test file one `site` and one `browser`, started at first use and closed after the file's last test. `site` is the built `dist/` deployed as production deploys it (`serveSite` in `tests/helpers/deployment.ts`: the compiled `vercel.ts` routes and headers, then `middleware.ts` behind its matcher, then the native recipe browse function and the static files), so every browser scenario runs against the real headers, CSP and content negotiation. A file adds its own file-scoped fixtures with `it.extend` (the recipe app's `pwa` comes from `tests/recipes/offline-app.helpers.ts`). `fixtures.ts` also holds the shared `PHONE` and `DESKTOP` viewports.
- Local browser launches use `monitoring/loopback-browser.ts`, which blocks external DNS via Chromium `--host-resolver-rules`.
- Write each scenario from what a visitor or caller would really do; a test must fail if the behavior it names is removed.
- Before deleting a test, map each rule it enforced to a scenario or a gate check, or record that the behavior was retired.
- Test the happy path: a visitor doing a normal thing in a supported setting, which includes no JavaScript, phone widths and the installed recipe app offline. A known failure state a visitor can reach in normal use, such as being rate limited, is in scope when the local deployment can produce it without a stand-in. Write no fault-injection tests: no failed or malformed downloads, server or network errors, malformed input, refused permissions, broken pages, rejected request methods, or a control that injects a violation to prove a check can fail. One exception, because a broken error reporter fails silently: `tests/site/error-reporting.test.ts` raises an uncaught error on a page served under the production origin and catches the report the browser posts; its endpoint is the suite's only stand-in, since the real receiver writes to CloudWatch.
- Each test case, its share of the suite's setup included, stays under 30 seconds on CI; less coverage beats a slower test. A longer one names its reason in a comment, and its PR names the test and its runtime.
- Browser tests wait for `!document.querySelector("astro-island[ssr]")` before interacting.
- Expectations come from the post frontmatter, `recipes.json`, `nutrition-data.json` and `legacy/blogthedata/url-map.json`, never from the code under test.
- The built-site sanity check is `tests/sanity/sanity-on-built-site.test.ts`; live acceptance is `tests/sanity/sanity-on-live-site.test.ts`.

## Worktrees

`npm run worktree:init` installs locked dependencies (`npm ci`) and points `core.hooksPath` at `.git-hooks` in a fresh worktree. No `.worktreeinclude` is needed: the only gitignored source file, `src/generated/route-manifest.js`, is written by `npm run build`, and nothing before a build needs it. There is no gitignored runtime configuration or local state.

## Architecture

### Portfolio and shared code

- **`src/pages/`:** the portfolio pages render with `src/layouts/Layout.astro`.
- **`src/components/`:** `Header`, `Footer`, `ContactMe`, `SocialLinks`, `StructuredData`, `Maintenance`, the navigation island `SiteNavigation.svelte`, the index-page sections in `home/`, and the `blog/` and `recipes/` subdirs.
- **`src/content/`:** `constants.ts` (`SITE_ORIGIN`, John's role and the site's self-description in the J18 wording, the blog and recipe descriptions, `siteLinks` for the navigation and footer, `socialLinks`, the privacy and terms update dates, and the Context7 Ask site key with the search note, Markdown section and `Link` value built from it; it imports no assets, so the middleware, `agent-pages.ts` and the navigation island can import it), `types.ts`, `agent-pages.ts` (the agent Markdown pages the router answers), and the blog collections in `blog/`, defined in `src/content.config.ts`.
- **`middleware.ts`:** the Vercel routing middleware boundary: invocation matchers that exclude assets and API/data files while retaining negotiated pages, explicit Markdown and native recipe browsing, and a default export that passes the route manifest and `process.env.VERCEL_ENV` and `MAINTENANCE_MODE` to `siteRouter` (`src/lib/site-router.ts`). `siteRouter` parses `VERCEL_ENV`, which selects the Preview-widened `vercel.ts` CSP, and the maintenance switch (both by `src/lib/build-env.ts`) once, before the first request, so an unknown value fails every request loudly. It builds each answer's header fields once, as plain objects, answers agent Markdown through `agentRouter` (`src/lib/agent-response.ts`), and returns each request's Vercel answer itself: `next()` to the page or file, `rewrite()` to the recipe browse function or a Markdown sibling, or its own `Response`. `markdownRoutes` come from `build/markdown-siblings.ts`, and `build/checks/agent-discovery.ts` fails the build when a sibling is not its key's `.md` file. Published portfolio, blog and recipe pages negotiate HTML or Markdown by `Accept`, with `Vary: Accept`. Portfolio bodies are inline; `build/markdown-siblings.ts` converts actual published blog HTML and canonical recipe documents into static `.md` siblings during `astro build`. The edge manifest contains route/file pairs, never article bodies. Explicit `.md` requests serve Markdown regardless of `Accept`; unknown page paths retain the Markdown 404. Static files (other extensions, and all `/recipes/data/` files) are never negotiated or answered 406. Paths decode by segment and match case-sensitively. Recipe Markdown uses four servings in US measures and retains source uncertainty; browser query controls remain on HTML. Offline recipe snapshots cache the variants with explicit Accept keys, using the same negotiation helper as middleware. AWS image hosting remains retained. Negotiated page responses, the recipe browse rewrite and every Markdown response carry the Context7 Ask `Link: <…>; rel="search"` header; static files and 406s do not.
- **Route manifest:** the `routeManifest` integration in `astro.config.ts`, registered last, writes each blog and recipe page's Markdown sibling and then the gitignored `src/generated/route-manifest.js` from Astro's own `astro:build:done` page list (`export const routes = [...]`, one `/path/` per built page, `/` for the index, error pages excluded, and `export const markdownRoutes = [...]`, each page key with its sibling). `middleware.ts` imports it, and Vercel bundles the middleware after `npm run build`, so it ships that build's list. The tracked `route-manifest.d.ts` types the import, so `check:ts` and knip pass before any build. `siteRouter` takes the route manifest and environment as arguments; `tests/sanity/sanity-on-built-site.test.ts` drives the real default export.
- **HTML output:** Astro owns lossless compression (`compressHTML: true`). Portfolio headings declare stable ids in their source; blog and recipe headings retain their section-owned ids. The static-only asset integration in `astro.config.ts` pins generated scripts and imports and uses `astro:build:done` to pin static stylesheet links through `build/vercel-static-assets.ts`. Its edits preserve inline script bytes and island DOM, including hydration comments. Astro runs `astro:build:done` hooks in integration order, so the Markdown siblings convert the pinned pages and the build checks, last, read every file the integrations wrote; recipe-worker generation runs after `astro build`.
- **`astro.config.ts`:** the site URL flips between `localhost:4321` (dev) and `SITE_ORIGIN` (`https://www.jsolly.com`, from `src/content/constants.ts`, which `src/` and `build/` share) in production. It sets `trailingSlash: "always"` and `prerenderConflictBehavior: "error"`, and renders Markdown with the satteri processor (`smartPunctuation` and `gfm` off) and Prism highlighting, because Shiki emits inline styles under the CSP. The `@astrojs/sitemap` options list every built page except the noindex `/blog/search/` and `/recipes/saved/` and the retired category and recipe notices (`filter` over `SITEMAP_EXCLUDED`; the integration drops 404 and 500 itself; other `/recipes/` pages are listed, J12) and give each post a `lastmod` from its frontmatter `updated` (`serialize`). The config reads those times once at load with `postLastmods` (`POSTS_DIR` and `POST_FILES` in `src/lib/blog/constants.ts`), because the integration swallows a throw inside `serialize` and the build would pass without a sitemap.
- **Site files:** `public/robots.txt` disallows only `/blog/search/`; the legacy host's `robots.txt` disallows nothing, so crawlers follow its 301s. Both hosts' `.well-known/security.txt` (Contact `https://www.jsolly.com/contact/`, J15) share one `Expires`; bump both together yearly. The daily cutover verifier (`.github/workflows/legacy-redirects.yml`) reads the live files' `Expires` with the parser and reader in `build/site-files.ts` (LF or CRLF lines) and fails 30 days before it passes. `public/f39625a7d33d4ad098b88670f5eed922.txt` is the IndexNow ownership key for `www.jsolly.com`, whose contents are its own basename: engines fetch it from the root to verify the host before accepting URL submissions, so it is published deliberately and is not a secret. This repository is public, so that value must never be reused as, or derived from, a credential, and no credential may be derived from it; it authenticates nothing but "this host opted into IndexNow", and a submission is only a crawl hint the engine verifies by fetching the URL. Submission itself runs through OpenSEO outside this repo, for the URLs a deploy changed, never the whole site; Google does not use IndexNow. Rotation starts at OpenSEO, which mints and holds the key (`submit_indexnow_urls` takes a project and URLs, not a key), so a hex file generated here would not match: publish the new key file OpenSEO reports, confirm a submit succeeds, then delete the old one. Nothing in this repo reads the value, so this file's only job is to keep matching the key OpenSEO sends.
- **`docs/`:** `publishing.md` (PagesCMS editing), `accessibility.md` and `shared-infra.md` (the scheduled-check events the axe audit and Production sanity write), `recipes.md` (recipe data, pipeline, settings and offline operations), `recipes-evidence/` (recipe provenance, J17: kept byte-for-byte, skipped by Biome and markdownlint, its `.py` an inert record), `legacy-redirects.md` (legacy deployment, monitoring and recovery), `client-errors.md` (browser error reporting, its CloudWatch stack and alarm, and the daily CloudWatch-to-Todoist routine).

### Blog

- **`src/layouts/BlogLayout.astro`:** section metadata and CSP wrapper around the shared `SiteShell`, with a Markdown alternate for each published page outside maintenance mode. It honors `MAINTENANCE_MODE` (the notice replaces the body, and the page's head slot, its post JSON-LD and article meta included, is dropped). A page script that wires content of the default slot stays after the layout, behind `SiteShell`'s error reporting, and renders only outside maintenance (`{!maintenance && <script>…</script>}`, as `blog/[slug].astro` does), so a maintenance build ships no script for content it never rendered while a rendered page missing what its script needs still throws and is reported. With `section="blog"` it adds the per-page `img-src` (same-origin and data images) and `frame-src` (same-origin notebooks, YouTube No-Cookie, diagrams.net) CSP directives, failing the build when `Astro.csp` is unavailable. It imports scoped `src/styles/blog/blog.css` directly and the section's `no-script.css` through `?url` (linked inside `<noscript>`); `SiteShell` owns the shared main stylesheet.
- **Routes:** `/blog/`, `/blog/all-posts/`, `/blog/category/<slug>/` (slug case kept, e.g. `Geodev`; the `category/` folder is Astro's routing layout), `/blog/works-cited/`, and the noindex `/blog/search/`, whose `Search` island reads `?searched=` and fetches the `/blog/search-index.json` endpoint (a MiniSearch index prebuilt from all published article text; hits show the page's own post cards). One page per published post, `/blog/<slug>/` (`blog/[slug].astro`, slug case kept), carries breadcrumbs, related cards, share links and BlogPosting JSON-LD on jsolly.com URLs; its script copies a heading link's address on the post's canonical URL and announces it in the status region for three seconds (a missing clipboard copies nothing, a refused permission stays quiet, any other failure is logged and reported as `blog-copy`), and throws when the region is missing. The `/blog/rss.xml` and `/blog/atom.xml` endpoints list the twenty most recently updated posts; BlogLayout links both as alternates, and `vercel.ts` sends their Content-Types, which a static build cannot.
- **`src/components/blog/`:** `BlogNavigation` (the blog chrome), `PostCards` (the card list with its load-more island), `AuthorCard` (whose `h2#about-author` is a legacy fragment id) and `Search`, which loads the index at mount within a 15-second deadline, logs and reports a failed load as `blog-search` and offers Try again, and announces result counts once typing pauses.
- **`src/lib/blog/`:**
  - `post-loader.ts`: the PagesCMS post loader on Astro's public loader API (`parsePost` splits frontmatter, YAML core schema, from the body), plus `postLastmods`, read at config load, so a bad post file or a slug two files share fails the build there, named.
  - `schemas.ts`: the post and category schemas, plus `publishedContent` and `categoryCounts` (the pure checks, draft filter, orderings and category names). The build fails on an empty article, a duplicate category slug, an unknown category or a `related` slug naming no post; a duplicate post slug fails earlier, in `postLastmods`.
  - `content.ts`: only the `getCollection` wiring (`blogContent`, `blogNavigation`).
  - `cards.ts`: `cards`, the pure post card data (UTC date labels, the same-day updated rule, reading time), and `dateLabel`.
  - `urls.ts`: `postHref` and `categoryHref`, slug case kept; dependency-free, so client islands can import them without the sanitizer.
  - `types.ts`: `Card`, `CardPost`, `FeedPost`.
  - `html.ts`: the article sanitizer and heading ids. `images.ts` owns local responsive image lookup and validates authored image paths.
  - `feeds.ts`: the pure `rssFeed` and `atomFeed` builders, links on the Astro `site`, and `legacyFeedIds`, whose compatibility rule is in Invariants.
  - `search.ts`: the search index parse and MiniSearch.
  - `constants.ts`: `POSTS_DIR`, `POST_FILES`, `CATEGORIES_DIR`, `DEFAULT_IMAGE`, `EMBED_HOSTS`, `FEEDS` (each feed's path, media type and alternate title), the feed title and description, `LEGACY_SITE` and `ATOM_FEED_ID`.
- **`.pages.yml`:** the PagesCMS config. Media uploads land in `public/blog/media` and are served at `/blog/media`; the posts and categories paths are `POSTS_DIR` and `CATEGORIES_DIR`.

### Recipes

Read [docs/recipes.md](docs/recipes.md) before changing recipe data, assistant downloads, settings or the offline app. It owns their formats, cooking and nutrition limitations, regeneration steps, install/update behavior and legacy-worker operations.

- `src/pages/recipes/` owns the landing, collection and individual recipe routes. `RecipeLayout.astro` supplies the recipe stylesheet and app head tags through BlogLayout.
- `src/components/recipes/` holds the canonical JSON, the recipe modules and Svelte controls. `RecipeExperience.astro` supplies six initial summaries, private server card fragments, the collection island and no-JavaScript pagination; `RecipePage.svelte` supplies individual pages, the only recipe view besides card print packets; library cards navigate to them.
- `src/styles/recipes/` holds the recipe and no-JavaScript styles. `RecipeContent.svelte` shares screen and print cooking content; recipe pages print their existing DOM. `recipe-export.ts` builds the Markdown and JSON assistant downloads.
- Every ingredient has a positive measured amount and an explicit cooking weight basis. `ingredient-units.ts` shows up to three simultaneous equivalents through reviewed `weightRef` identities, with whole-gram labels and sub-gram pinches; invalid or unresolved measurements fail validation. Household portions never come from ingredient-name guesses. `cooking-quantities.ts` resolves identified instruction amounts. Keep the required pressure-liquid mL volume in cooking preparation in every mode. Developer evidence stays out of conversion copy in cooking views and downloads.
- Published recipes must qualify as keto and have a `sharedTable` note. `recipe-context.ts` enforces that boundary, requires each recipe's recorded nutrition to follow from its current ingredients and rows (`recipe-nutrition-integrity.ts`), attaches beside each `weightRef` the `weightReference` it names, and throws a typed `RecipeLibraryError` on any unknown weight reference or unmatched nutrition row, after `recipe-schema.server.ts` validates the canonical registries; each entry point calls `loadRecipeLibrary()` from `recipe-data.server.ts`, so importing it runs nothing. Canonical recipe pages and card print packets share that serving guidance; the library lists summaries and links. Retirement notices preserve excluded URLs, and legacy fragments navigate to those canonical notices. Source records remain in `docs/recipes-archive/`. Measured optional sides use an independent diner count, carried through saved settings and `sideDiners` URLs, and never change base nutrition.
- `src/components/recipes/tools/` holds the recipe command-line tools: assistant-data sync, USDA lookup and nutrition refresh/reconcile, the unit and nutrition audits and ingredient ordering. Each is strict TypeScript that reads and writes files, output and the USDA API directly; `cli.ts` holds the shared exit-code and file helpers. A tool other modules import (`usda.ts`, `reconcile-nutrition.ts`) runs as a command only inside its `import.meta.main` block. `build/recipes/` holds the recipe service worker and its build: `service-worker.ts` is the worker itself, `startRecipeWorker(config)` on its real globals; `worker/` holds the modules it shares with the build (routing, shell snapshots, the saved registry, download verification, messages and configuration); and `pwa-build.ts` follows what the built recipe pages load (`pwa-references.ts`) to write each recipe's offline manifest and the worker, refusing any path that is not a plain path inside the site (`buildRecipePwa(root, { assetPin })`, which its command calls on dist/). Persisted cache names and record shapes in `worker/snapshots.ts` and `worker/saved-registry.ts` are read by installed workers across releases; never rename them. `tests/recipes/offline-app.test.ts` drives the real worker in Chromium across deployments `tests/recipes/offline-app.helpers.ts` builds from dist/, finding updates through in-scope navigations as browsers do. The manifest and icons are under `public/recipes/pwa/`; illustrations are under `public/recipes/media/`.

### Legacy host (`legacy/blogthedata/`)

- **The project:** the redirect-only static project for the old blog hosts (blogthedata.com, `www.blogthedata.com`, `blogthedata.vercel.app`), owned by this repo. It is the Root Directory of the separate Vercel project `blogthedata` and is live from protected `jsolly/jsolly-website` main. Auto-assign Custom Production Domains stays off unless John turns it back on; staged builds do not replace the proven domain deployment. See `docs/legacy-redirects.md` before changing or promoting it.
- **`url-map.json`** is the source of truth, checked against its contract wherever it is read (`parseUrlMap`, or `urlMapOf` for the feeds' JSON import, in `build/blogthedata-redirects.ts`): each row of known old paths 301s to `https://www.jsolly.com/...`, serves a file from `public/`, or stays 404 (the static `public/404.html`; no catch-all). Rows of class `service-worker` also get the no-cache JavaScript headers. `meta.freeze_sha` records the awesome-blog source freeze SHA pinned at C0.
- **`url-union.json`** records every known old path, its evidence and whether it was served 200 in the frozen source. See Invariants for the redirect edit flow.
- **`public/`** holds only `404.html`, `robots.txt`, `.well-known/security.txt` (the site files policy above) and the two kill-switch service workers.
- **`fragment-ids.json`:** the fragment ids each old page offered, generated from the frozen awesome-blog build at C0. The manifest records its source SHA; temporary generation tools are retired.
- **Cutover verifier:** `monitoring/verify-blogthedata-cutover.ts` checks the live hosts against `url-map.json` and `url-union.json` daily through `.github/workflows/legacy-redirects.yml` (`--production`, `--production --sample`, `--base-url <url>`). Its plan (`monitoring/cutover/plan.ts`) lists the expected answers and its runner (`cutover/verify.ts`) requests them. It is not part of required CI and imports the repo's own modules, so it needs `npm ci` first. A `--base-url` must be https (http only for a loopback stub).
- **Source freeze:** C0 retired the temporary import/generation tools and their tests. `url-map.json` and `fragment-ids.json` retain the frozen source SHA, also recorded in `docs/legacy-redirects.md`. Historical tools remain in Git history; publishing continues through the destination workflow after cutover.

## Invariants

These hold for every change. Where a browser test enforces one, it is named; the rest are policy that review checks.

- **The heading-fragment algorithm is frozen.** Blog heading ids come from `headingId` in `src/lib/blog/html.ts`, the old blog's h1–h3 algorithm; old links and `legacy/blogthedata/fragment-ids.json` depend on its output, and `build/checks/legacy-links.ts` fails the build when an old fragment id no longer lands. Do not change it, and keep a heading's text when its fragment must stay stable. Portfolio headings keep their existing explicit ids; blog and recipe pages own their ids. Recipe pages get no generated ids: on `/recipes/`, the h1's `#easy-meals--smoothies`, the card wrapper's `#meal-results` and the author card's `#about-author` are hand-written legacy-fragment ids from the old post; each recipe's section id on its page is its recipe id. To accommodate legacy blogthedata.com links, `/recipes/#<recipe-id>` redirects client-side (`location.replace`) to `/recipes/<recipe-id>/` with the saved settings, and that page's Back then follows its collection link (`tests/redirects/old-recipe-links.test.ts`).
- **Slugs are case-sensitive and stable.** Post, category and recipe slugs are URLs that old redirects, feeds and links point at; never rename or re-case one; policy.
- **PagesCMS owns its formats** (`docs/publishing.md`). `published` and `updated` are ISO 8601 strings with seconds and an explicit offset, string fields rather than date controls, parsed with the YAML core schema; date-only or offset-less values fail the build. The body stays PagesCMS's Markdown code editor: no WYSIWYG editor without a verified complex-article roundtrip (tables, code, embeds); policy. `settings.content.merge: true` keeps unmanaged frontmatter (`legacyId`, `legacyImage`, `legacyAuthorId`). PagesCMS writes category JSON as `JSON.stringify(x, null, 2)` with no final newline, so `biome.jsonc` turns the formatter off for `src/content/blog/categories/**` only, linting kept on; never reformat those files.
- **Blog images are first-party.** Migrated hero, body and card images use responsive WebP families under `public/blog/media/migrated/`. `docs/blog-images.md` owns the provenance and repeatable integrity check. Original S3/CloudFront resources remain retained; rehosting does not authorize retirement.
- **Legacy feed ids (J8).** For posts that predate the merge (a `post` row in `url-map.json`), the RSS `<guid>` (with `isPermaLink="false"`) and the Atom entry `<id>` stay `https://www.blogthedata.com/post/<slug>/`, and the Atom feed id stays `https://www.blogthedata.com/atom/` (`ATOM_FEED_ID`). New posts get jsolly.com ids. Adding or removing a post row changes that post's feed id, and subscribers see it again as a new item; `build/checks/feeds.ts` fails the build when a listed post's id differs from what `url-map.json` gives it.
- **Retain the legacy kill-switch workers.** Keep both workers listed in [docs/recipes.md](docs/recipes.md) as long as the old host is served. `tests/redirects/old-site-service-workers.test.ts` verifies their behavior.
- **The `legacy/blogthedata` edit flow.** Edit `url-map.json` (and `url-union.json` when the edit adds a known path), run `npm run redirects:write`, and commit all three; CI's `redirects:check` fails on drift.
- **No `Encryption` in security.txt** (policy, no check). `public/pgp-key.txt`, the old blog's key, expired on 2023-05-08 and stays only because the legacy `/pgp-key.txt` redirect (SEC-001) and two posts link to it. Re-add `Encryption` to both hosts' security.txt only after John publishes a current key.
- **Follow the recipe pipeline.** [docs/recipes.md](docs/recipes.md) owns the data and regeneration contract; treat its evidence directory as an inert record.
- **Context7 Ask verification.** Context7 checks the `context7-site-verification` meta tag (in both `Layout.astro` and `BlogLayout.astro` heads) and the hidden `data-context7-ask` note that opens `SiteShell.astro`'s body; keep both, maintenance included (the build checks skip a maintenance build, so review covers it). The note is not a heading and contains none, so the page's own `h1` opens the document's outline, in the maintenance build too; policy. Every Markdown body, maintenance and 404 included, ends with the Search section: `withSiteSearch` (`agent-pages.ts`) runs once in the `markdown` helper of `agentRouter` (`src/lib/agent-response.ts`), which builds every Markdown answer the router sends itself, and once in `siblingMarkdown` (`build/markdown-siblings.ts`) for each sibling. `public/llms.txt` carries it after the summary. `build/checks/agent-discovery.ts` fails the build when a page loses the meta tag or the note, or a Markdown body or `llms.txt` loses the Search section.
- **Popover focus.** `NutritionHelp.svelte` and `FilterMultiSelect.svelte` suppress unconditional close auto-focus and restore the trigger only when focus remains inside their panel. Both are nonmodal, so an outside control keeps focus and Tab can move on. Multi-choice filters focus the first enabled button synchronously on opening; queued autofocus must not reclaim focus after Tab. The filters-and-help scenarios in `tests/recipes/library-browsing.test.ts` cover keyboard and pointer use; re-run them on any bits-ui bump.
- **Service workers blocked.** The production sanity check's browser runs with Playwright's `serviceWorkers: "block"`, under which `register()` resolves with no registration; `mountRecipePwa` (`src/components/recipes/recipe-pwa-controller.ts`) then returns early and leaves the install instructions instead of logging or reporting an error. `tests/sanity/sanity-on-built-site.test.ts` covers this case in its worker-blocked run.
- **Shared stylesheet ownership.** Portfolio, blog and recipes use the shared shell and `src/styles/main.css` theme/UI entry. Blog and recipe sheets retain scoped content and cooking/print rules. Review selector changes and verify all three sections at desktop and mobile widths, in light/dark mode, including native fallbacks and recipe printing. Keep one Tailwind entry and its explicit source set (Conventions); policy.

## Deploy

Production deploy is owned by **Vercel's GitHub integration** — a merge to `main` triggers the Vercel build and deploy. There is no local `npm run deploy` or CLI deploy step in the release process.

**Vercel Previews only for `preview/` branches.** Production Git deploys stay on `main`. Vercel's Git integration builds a Preview for a pushed branch named `preview/**` (`vercel.ts` `git.deploymentEnabled`); every other branch builds nothing. The branch's stable Vercel URL tracks its latest push. Agents create or push a `preview/<name>` branch only when John asks: push the work to that branch (no PR or extra commit needed), wait for its Vercel deployment, and open the branch URL; John's optional `/preview-link` skill automates this. Fork PRs are not built without a team member's approval (Vercel Git Fork Protection), and that setting must stay on.

If a green merge creates no Vercel deployment, verify that the project's Git connection uses the current GitHub repository ID. Recreating a repository under the same name can leave Vercel linked to the old ID. Reconnect the current repository through Vercel's Git settings; the repository name alone does not prove the connection is current.

`npm run build:maintenance` swaps in the maintenance page. To take the site offline temporarily, set `MAINTENANCE_MODE=true` in the Vercel project env (or redeploy from the Vercel dashboard with that env) — not via a local CLI deploy. `src/lib/build-env.ts` parses the build's switches: `MAINTENANCE_MODE` accepts only `true` or `false`, `VERCEL_ENV` only Vercel's `production`, `preview` or `development`, and a Vercel build (`VERCEL=1`) needs Skew Protection on and a `VERCEL_DEPLOYMENT_ID` to pin its assets; any other value fails the build.

## CI and local checks

- `.git-hooks/pre-commit` runs fast local checks: Markdown lint when Markdown is staged, Biome and `check:ts`. Docs-only commits stop after Markdown lint. The browser suite needs a build, so it runs in CI.
- GitHub Actions (`.github/workflows/ci.yml`) runs one `ci` job covering path-scoped `check:actions` and `cfn-lint`, Biome, YAML lint, Knip, `redirects:check`, `recipes:check`, `recipes:audit`, Markdown lint, `check:ts`, `npm run build`, the browser suite (`npm test`), and `npm run check:a11y` ([development and release](docs/development.md)).
- The same template-sample axe audit runs in `.github/workflows/a11y.yml` after each push to `main`, daily and on dispatch, outside required `ci`; it reports to shared-infra's `/shared-infra/scheduled-checks` log group through OIDC ([accessibility](docs/accessibility.md), [shared-infra fields → Coverage](docs/shared-infra.md#coverage)).

## Conventions

- **Tabs** for indentation (Biome default, also matches `biome.jsonc`).
- **Tailwind utilities** over custom CSS; theme tokens live in `src/styles/`.
- **Tailwind sources are explicit.** `src/styles/main.css` is the single Tailwind entry for all sections. It imports `source(none)` and scans UI under `src/components`, `src/layouts`, `src/pages` and `src/lib`, including installed shadcn parts. Content-only `lib/blog`, `components/recipes` and `pages/recipes` are excluded; recipe controls currently use semantic CSS rather than utility strings. Add actual UI sources if that changes. No duplicate blog theme or Tailwind entry.
- **Blog stylesheets are layered.** Every blog and recipe stylesheet and every recipe component `<style>` block declares `@layer properties, theme, base, components, utilities, blog, blog-no-script;`. Ported rules sit in `blog` (or `blog-no-script`), declared last, so the relative cascade is unchanged.
- **Whitespace is lossless.** `astro.config.ts` sets `compressHTML: true`; Astro 7's default `"jsx"` drops line-break whitespace next to elements and glues prose to inline links and code.
- **Heading IDs are stable source attributes.** Portfolio headings declare their existing fragment ids explicitly, independent of later text edits. Blog and recipe pages own their ids separately (Invariants → heading-fragment algorithm).
- **Code layout.** Logic lives in modules (`src/lib/blog/*.ts`, `src/components/recipes/*.ts`), with types in `types.ts` and literals in `constants.ts`. `content.ts` is collection wiring only. Pages stay flat where Astro routing allows. Modules use the browser, Node and Vercel globals where they need them; nothing exists only so a test can replace it. `src/types/unknown-json.d.ts` types `JSON.parse` and `Body.json()` as `unknown`, so outside JSON reaches typed code only through a parser; the shared JSON guards live in `src/lib/guards.ts`. A command-line module that others import keeps its command in an `import.meta.main` block, so importing it runs nothing.
- **Import specifiers.** Modules under `src/`, `api/`, `middleware.ts` and `vercel.ts` name each relative import by its compiled `.js` file: Vercel's Node builder compiles every file a function reaches on its own and rewrites no specifier, so a `.ts` specifier names a file the deployment lacks. `build/`, `monitoring/`, `scripts/`, `tests/` and `vitest.config.ts` keep `.ts` specifiers, which Node's type stripping and Vitest run directly (`biome.jsonc` enforces both conventions). A plain Node command that reaches `src/` preloads `build/ts-sources.ts` (`node --import ./build/ts-sources.ts <entry>`, as the `build`, `recipes:*` scripts and the tool usage lines do), which resolves those `.js` names to the `.ts` sources beside them.

## Local UI verification

No auth — public UI only. Inspect affected portfolio, blog and recipe routes on
desktop and mobile. Capture screenshots, check light and dark modes, exercise
changed controls with keyboard and pointer, and check the browser console for
errors. Preserve native fallbacks and recipe printing when those views change.

- **Dev server:** `npm run dev` → <http://localhost:4321>
- **Auth:** none — public pages only. No `DEFAULT_USER` / `DEFAULT_PASSWORD`.

## Production sanity

The **Production sanity** workflow is a separate post-deployment gate. It waits
for the intended production release and verifies the public browser flow with
`npm run sanity:production`. The origin is pinned (`PRODUCTION_ORIGIN`) in
`monitoring/production-sanity-scenario.ts`; the workflow uses no deployment secrets.
Vercel Git deployment and the existing PR CI checks remain unchanged.

The browser scenario is GET only, runs at a phone width with service workers
blocked, and lists its steps at the top of `monitoring/production-sanity-scenario.ts`.
Separately, `tests/sanity/sanity-on-live-site.test.ts` posts one info-level
forwarding probe to `/api/client-error/` and requires `204`, proving browser
error reports still reach CloudWatch (`docs/client-errors.md`). The
runner, `monitoring/production-sanity.ts`, is maintained in this repository; it
takes the scenario, request, browser launcher and artifacts directory as
arguments and writes its artifacts only under that directory.
Review runner changes with the scenario contracts and built-site sanity suite.
`tests/sanity/sanity-on-built-site.test.ts` runs the same scenario through the
runner against the built site served by `tests/helpers/deployment.ts`, in
both the worker-blocked and the worker-enabled context, and fails if any
request it makes is not a GET.

Daily and manual runs on `main` then report to shared-infra's
`/shared-infra/scheduled-checks` log group through OIDC
(`monitoring/production-sanity-report.ts`): when the report reaches CloudWatch, a
failed run writes one `check-failed` error that emails John, and every run writes a
heartbeat whose absence for about 30 hours does too. The report job is
`continue-on-error`, so the sanity job alone decides the run's conclusion.
Post-deployment runs do not report. What each gap leaves uncovered is listed in
[shared-infra fields → Coverage](docs/shared-infra.md#coverage).

The release process must wait for the exact release's Production sanity run to succeed and
record its URL. Missing, failed, cancelled, skipped or timed-out runs are not
success. If the automatic trigger is missing, dispatch the workflow on `main`
with the full expected release SHA and a unique request ID, then follow that
specific run. Preserve `production-sanity-artifacts/` diagnostics when a check fails.

## Dependabot CI

Dependabot PRs run the same `ci` check as every other PR; labels start no runs.
Dependabot PRs auto-merge once `ci` passes (`.github/workflows/dependabot-auto-merge.yml`).
Agents still don't rebase or re-run them by hand: that saves CI minutes.
Skipped or absent checks never authorize a merge. See the repository CI workflow
and [release instructions](docs/development.md).

## Git hooks

This repo owns one thin direct hook, `.git-hooks/pre-commit`. `npm run worktree:init` sets `core.hooksPath` to `.git-hooks`, so Git runs each checkout's hook straight from its working tree. Pre-commit runs fast local checks; required CI runs everything else ([development and release](docs/development.md#git-hooks)). Secret leaks are caught by GitHub push protection and vulnerable dependencies by Dependabot alerts, both repository settings.

## Configuration

Keep standard tool configuration files at the repository root where each tool, editor, and IDE discovers them natively (`astro.config.ts`, `biome.jsonc`, `knip.json`, `vitest.config.ts`, `tsconfig.json`, `tsconfig.node.json`, `tsconfig.worker.json`, `.markdownlint-cli2.jsonc`, `.yamllint`). Use `config/` only for repository-owned manifests (`config/aws/`, `config/security/`). See [configuration guidance](config/README.md).

## Repository ownership

This repo maintains its executable helpers, agent instructions and workflow
contracts. Changes in another repo do not automatically rewrite this one. A
cross-repository migration needs the user's explicit scope, independent review,
and a separate verified PR in each affected repository.

## Content Security Policy

Astro `security.csp` emits per-page hashes for the island bootstrap and owns
`default-src`/`script-src`. Vercel keeps the other resource restrictions and
`frame-ancestors` in its response header. `frame-ancestors 'self'` lets blog posts frame the static notebook pages in `public/notebooks/`. Do not add a conflicting header
`script-src` or `default-src`, or allow arbitrary inline scripts. Verify built
pages with both policies; Astro dev/preview alone does not apply Vercel headers.

The header restricts `img-src` to same-origin and data images, and sets
`form-action 'self'`, which does not fall back to `default-src`. Browsers enforce
the intersection with Astro's per-page policy; BlogLayout adds the same-origin
and data image directive on blog pages.
`tests/security/content-security-policy.test.ts` runs these pages in Chromium with the header served on every response, and fails on any `securitypolicyviolation`:

- `/blog/`, and posts with YouTube No-Cookie, same-origin notebook and diagrams.net embeds;
- a `/blog/search/?searched=django` search (the island parses its index with zod, whose JIT `search.ts` turns off);
- `/about/`;
- a recipe page, `/recipes/greek-turkey-patties/`, with its notation dialog opened (its island scripts and same-origin images, plus the bits-ui dialog's inline styles under `style-src 'unsafe-inline'`);
- `/recipes/meals/` with a filter and the nutrition help popovers opened;
- a no-JavaScript search result, `/recipes/meals/?browse=1&q=salmon`, which the browse function renders per request with the page's own scripts and meta policy;
- the `/recipes/` landing page;
- the legacy link `/recipes/#lemon-salmon-and-asparagus`, through its client-side redirect to that recipe's page.

On the recipe pages it also waits for the recipe service worker to control the page at scope `/recipes/`, and it checks that every other page has no service worker registered.

**Vercel Toolbar on Previews.** `src/lib/csp-policy.ts` owns the toolbar's
`vercel.live`, Pusher and Vercel asset hosts. Builds with `VERCEL_ENV=preview` add
them to the Astro meta, and on Preview deployments the middleware sends the
`vercel.ts` header policy with them added to `img-src`, `style-src` and
`font-src`. Production builds and responses keep the reviewed policies unchanged.

Astro lists every inline script hash of the build in each page's meta policy,
so an inline `<script>` on a blog page also adds its hash to the portfolio pages.

## Agent environment

Use this repository's AGENTS.md and [development guide](docs/development.md).
Run `npm run worktree:init` to install locked dependencies and configure `.git-hooks` (Node 26 per `.nvmrc`).
No private configuration repo, external instruction import or global skill is
required. Optional personal skills do not change this repository's authority.
