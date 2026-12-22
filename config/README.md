# Configuration

Standard tool configuration files live at the repository root where each tool, editor, and IDE discovers them natively (`astro.config.ts`, `biome.jsonc`, `knip.json`, `vitest.config.ts`, `tsconfig.json`, `tsconfig.node.json`, `tsconfig.worker.json`, `.markdownlint-cli2.jsonc`, `.yamllint`).

`config/` holds only repository-owned manifests and domain configuration that third-party CLIs do not auto-discover:

- `config/aws/client-errors/` owns the CloudFormation template for browser client-error logging (`docs/client-errors.md`).
- `config/aws/migration-backups/` owns the retained CloudFormation template for the legacy backup bucket (`docs/migration-backups.md`).
- `config/security/client-error-limits.json` owns SDK rate-limit rule IDs and timeouts for `/api/client-error/`.

## Root configuration

| Root path | Purpose |
| --- | --- |
| `package.json`, `package-lock.json` | npm manifest, scripts, lockfile, and CI cache key. |
| `.nvmrc` | Pinned Node major (`26`) for local version managers and GitHub Actions (`actions/setup-node`). |
| `.npmrc` | npm per-project settings (`yes=false`, `min-release-age`). |
| `astro.config.ts` | Astro, sitemap, Markdown rendering, CSP, route manifest, and Vite settings. |
| `tsconfig.json`, `tsconfig.node.json`, `tsconfig.worker.json` | Strict, erasable-syntax-only TypeScript: `tsconfig.json` for the Astro/Svelte app, Edge middleware and Vercel config; `tsconfig.node.json` extends it with Node types for `api/`, `build/`, `monitoring/`, `tests/` and `vitest.config.ts`; `tsconfig.worker.json` checks the recipe service worker without DOM or Node types. |
| `biome.jsonc` | Biome lint/format rules, globs, and PagesCMS category formatting exception. |
| `knip.json` | Dead-code analysis entry points and ignores. |
| `vitest.config.ts` | Vitest suite selection (`e2e`, `production`) and timeouts. |
| `.markdownlint-cli2.jsonc`, `.yamllint` | Markdown and YAML lint policies. |
| `components.json` | shadcn-svelte project configuration. |
| `.pages.yml` | PagesCMS content formats and media paths. |
| `vercel.ts` | Vercel Git build configuration (headers, redirects, function limits, preview branch rules). `legacy/blogthedata/vercel.json` belongs to the separate legacy redirect project. |
| `.gitignore` | Git ignore rules. |
| `.github/workflows/`, `.github/dependabot.yml` | GitHub Actions and Dependabot native locations. |
| `.codex/environments/environment.toml`, `.cursor/`, `.claude/settings.json` | Agent environment hooks delegating setup to `npm run worktree:init`. |
| `.git-hooks/pre-commit` | Thin repository Git hook enabled via `core.hooksPath`. |
