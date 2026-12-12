# Lead-Only Judge Bundle Manifest

> **Blind-critic rule:** This file and the folder names under `references/` are for the **lead** only. Never pass `manifest.md`, file paths, repository names, or role labels (`reference` vs `ours`) to a blind critic. Hand blind critics only unlabeled, randomized **Candidate A / Candidate B** code excerpts (stripped of identifying paths, repo names, and comments naming which is the reference) alongside **only Part 1 (Blind Side-by-Side Craft Rubric)** of `scorecard.md`—never Part 2 or repo-specific sections.

## Repository Context

- **Target repository:** `jsolly/jsolly-website` (public)
- **Working branch:** `gauntlet/test-and-seam-overhaul` (Phase 1 black-box test rewrite, `tests/support/quarantine.ts`, and 8 verified `it.fails` bugs are already committed on this branch)
- **Type:** Non-visual (software architecture, Sans-I/O seams, strict TypeScript, and black-box behavioral testing; visual UI stays unchanged and verified by Playwright + axe)
- **Static storage:** None needed (all artifacts are lightweight Markdown/code references under `.gauntlet/test-and-seam-overhaul/`)

## Reference Artifacts

| Path | Role | Source | What it shows | What John likes |
| --- | --- | --- | --- | --- |
| `references/ship-watch-pr17/pr-summary.md` | `reference` | [`jsolly/ship-watch` PR #17](https://github.com/jsolly/ship-watch/pull/17) | End-to-end outcome and verification bar from PR #17 | Sans-I/O monolith breakup, explicit injectable seams, zero quarantines or xfails, hermetic black-box tests, and 100% strict static typing |
| `references/ship-watch-pr17/sans-io-seams.md` | `reference` | [`jsolly/ship-watch` PR #17](https://github.com/jsolly/ship-watch/pull/17) | Verbatim Python injectable `Clock`, `HttpTransport`, and `FileStateStore` / fail-closed loader patterns | Thin I/O adapters around pure, fail-closed domain logic with zero global monkey-patching |
| `references/ship-watch-pr17/hermetic-ts-tests.md` | `reference` | [`jsolly/ship-watch` PR #17](https://github.com/jsolly/ship-watch/pull/17) | Verbatim TypeScript `hermeticEnv` and black-box `deploy-infra-gate.test.ts` harness | Hermetic, strictly typed black-box scenario tests with zero global `process.env` mutation or private-symbol peeking |

## Lead Guidance: Keeping Blind Comparisons Genuinely Blind

1. `sans-io-seams.md` contains Python excerpts; use it to anchor Sans-I/O and injectable-boundary craft. For blind side-by-side Candidate A / Candidate B comparisons of TypeScript code, pair TypeScript excerpts with TypeScript references (`hermetic-ts-tests.md` plus the 1–2 genuinely best-in-class public TypeScript/Web references you gather) so language alone never reveals which candidate is ours.
2. Before changing code, gather one or two other genuinely best-in-class public TypeScript/Web references as supplemental craft bars, stripping all repo/path identifiers before handing them to blind critics.

## Cleanup Requirement

Keep `.gauntlet/test-and-seam-overhaul/` on `gauntlet/test-and-seam-overhaul` during the loop, land nothing on `main`, and delete `.gauntlet/test-and-seam-overhaul/` in a final cleanup commit on `gauntlet/test-and-seam-overhaul` once the loop finishes and before any merge to `main`.
