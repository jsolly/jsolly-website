# Scorecard: Test & Seam Craft Bar

## Part 1 — Blind Side-by-Side Craft Rubric (Safe for Blind Critics)

Pass **only Part 1** alongside unlabeled, randomized **Candidate A / Candidate B** code excerpts (stripped of paths, repository names, and role labels).

### Craft Criteria

1. **Sans-I/O purity:** Core business rules, parsing, state transitions, routing, and formatting contain zero direct network, filesystem, clock, timer, ambient environment, working-directory, or browser-global I/O. Every external dependency enters through a small, typed, explicit seam with production defaults at the outer boundary.
2. **Strict static typing craft:** Every file is strictly typed with zero untyped escape hatches (`any`/`Any`), zero type-suppression directives, zero unsafe type assertions or casts, zero ambient global mutations, and zero unvalidated coercions at external boundaries.
3. **Fail-closed honesty:** Invalid inputs, malformed configuration, missing required state, and unknown values fail loudly with clear errors rather than silently coercing, falling through, or swallowing faults.
4. **Hermetic black-box behavioral tests:** Tests exercise real public interfaces and realistic user scenarios, derive expectations from canonical data or documented specs (never from production helpers), clean up all resources deterministically, and never rely on monkey-patching globals, spying on console output, proxying runtime prototypes, inspecting internal caches/keys, or sleeping on arbitrary timers.
5. **Simplicity and cohesion:** No bloated god modules, no dead exports, no test-only seams or legacy compatibility layers, and concise, readable code that reads as if one cohesive author wrote it.

### Blind Automatic Fail Conditions

A candidate automatically loses a blind comparison if it contains:

- Any ambient global mutation (`env`, working directory, global timers, runtime prototypes) or hidden I/O inside core logic.
- Any `any`/`Any`, type-suppression directive, unsafe cast, or silent coercion at an external boundary.
- Any swallowed error, silent fallthrough, or unvalidated input acceptance.
- Any test-only seam, monkey-patch, console spy, internal cache/key peek, or white-box internal assertion.
- Verbatim copying of a reference instead of matching its craft level idiomatically.

---

## Part 2 — Repo-Specific Verification (Lead & Unblinded Verifier Only — NEVER Pass to Blind Critics)

### Audience and Goal

Single-owner personal Astro/Svelte/Vercel portfolio, blog, and offline keto recipe PWA (`www.jsolly.com`) maintained to a staff-level engineering bar: pure Sans-I/O cores with thin injectable boundaries, 100% strict TypeScript, zero quarantined seams or expected failures, unchanged visual UI, and every repository gate green.

### Repo-Specific Verifiable Must-Hits

1. **Zero quarantined seams:** `tests/support/quarantine.ts` is completely deleted, and no `QUARANTINE` markers, `vi.spyOn(console, ...)`, `vi.stubGlobal`, `vi.stubEnv`, `vi.useFakeTimers`, `process.env` mutations, `process.chdir`, `globalThis.window`/`document` mutations, fake Astro `LoaderContext` doubles, AWS SDK private config probes, `ServiceWorker.prototype.postMessage` proxies, or direct `CacheStorage` inspection/mutation hacks remain in tests.
2. **Zero xfails and all 8 pinned bugs fixed:** `npm test` and `npm run test:built` report `0 failed` and `0 expected fail` (`0` occurrences of `it.fails` / `test.fails`), with all 8 Phase 1 quarantined bugs genuinely fixed (never weakened or deleted).
3. **100% strict TypeScript coverage:** Every module and test supported by TypeScript is strictly type-checked under `npm run check:ts` with `0` errors, `0` warnings, `0 any`, `0 @ts-ignore`/`@ts-expect-error`, and `0` unsafe `as` casts, leaving no untyped JavaScript where strict TypeScript works.
4. **Visual UI unchanged and all `AGENTS.md` invariants preserved:** Visual UI remains unchanged (verified by Playwright browser suites and `npm run check:a11y:sample`), and every `AGENTS.md` invariant holds—Astro CSP hashes, Vercel Preview CSP widening, frozen blog heading IDs, case-sensitive slugs, PagesCMS formats, legacy J8 feed IDs, legacy kill-switch workers, Context7 Ask verification, popover focus behavior, blocked service-worker handling, shared stylesheet ownership, built `dist/` behavior, and both worker-blocked and worker-enabled recipe paths in built production smoke.
5. **Every repository, CI, security, and accessibility gate green:** `npx --no-install biome ci . --error-on-warnings`, `npm run check:knip`, `npm run check:md`, `npm run check:yaml`, `npm run check:actions`, `npm run redirects:check`, `npm run recipes:check`, `npm run check:ts`, `npm test`, `npm run build` (including `TEST_SUITE=csp`), `npm run test:built`, `npm run check:a11y:sample`, `npm run check:semgrep`, `npm run check:osv`, and `gitleaks` all pass cleanly.

### Repo-Specific Automatic Fail Conditions

The overhaul fails verification if it has:

- Any failing test, skipped test, or remaining `it.fails` / `QUARANTINE` marker.
- Any `tests/support/quarantine.ts` import or remaining test-only seam, monkey-patch, global mutation, or white-box assertion.
- Any `any`, `@ts-ignore`/`@ts-expect-error`, unsafe `as` cast, or untyped JS file left behind where strict TypeScript works.
- Any weakened assertion, deleted bug test, unintended visual UI regression, or broken `AGENTS.md` invariant.
- Any failing static, type, build/CSP, browser, accessibility, or security gate.
