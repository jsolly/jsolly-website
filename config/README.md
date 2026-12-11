# Configuration

Optional root-level settings live under `config/<domain>/`. Already nested
configuration stays with its component; test configuration lives in
`config/testing/`. Each setting has one repository-owned home:

- `security/client-error-limits.json` owns SDK rate-limit rule IDs and timeouts.
- `app/astro.ts` owns Astro, sitemap, Markdown rendering, CSP and Vite settings.
  Every Astro command selects it with `--config config/app/astro.ts`.
- `typescript/tsconfig.json` owns strict compiler settings (inherited by the
  native root `tsconfig.json` and `config/typescript/tsconfig.tests.json`) and
  the `$lib` path alias.
- `quality/biome.settings.jsonc` owns lint/format rules, globs and category
  formatting, selected explicitly with `--config-path`.
- `quality/knip.json` owns dead-code analysis settings (`--config`).
- `quality/yamllint.yaml` and `quality/.markdownlint-cli2.jsonc` own YAML and
  Markdown linting rules.
- `testing/vitest.config.mjs` owns Vitest suite discovery (`unit`, `built`,
  `csp`, `production`) and timeouts.

## Native configuration retained

| Native path | Reason retained |
| --- | --- |
| `package.json`, `package-lock.json` | npm manifest, scripts, lockfile and CI cache keys. |
| `.npmrc` | npm per-project settings (`yes=false`, `min-release-age`). |
| `.mise.toml`, `mise.lock` | Pinned tool versions and SHA-256 lockfile for `node`, `uv`, `gitleaks`, `osv-scanner`, `actionlint` and `shellcheck`. |
| `tsconfig.json` | Native project discovery for Astro, Vite, `svelte-check`, esbuild and shadcn-svelte. |
| `components.json` | shadcn-svelte project configuration. |
| `.pages.yml` | PagesCMS content formats and media paths. |
| `vercel.ts` | Vercel Git build configuration (headers, redirects, function limits, preview branch rules). `legacy/blogthedata/vercel.json` belongs to the separate legacy redirect project. |
| `.gitignore` | Git ignore rules. |
| `.github/workflows/`, `.github/dependabot.yml` | GitHub Actions and Dependabot native locations. |
| `.codex/environments/environment.toml`, `.cursor/`, `.claude/settings.json` | Agent environment hooks delegating setup to `gate/setup-agent-environment.sh`. |
| `.git-hooks/pre-commit`, `.git-hooks/pre-push` | Repository Git hooks enabled via `core.hooksPath`; `npm run gate` runs `gate/run.sh`. |
