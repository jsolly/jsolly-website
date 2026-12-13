# Reference: Hermetic Black-Box TypeScript Tests (`jsolly/ship-watch` PR #17)

Source: [`jsolly/ship-watch` PR #17](https://github.com/jsolly/ship-watch/pull/17) (`tests/support/env.ts`, `tests/deploy-infra-gate.test.ts`).

## Pattern 1: Scrubbed child environment, never `process.env` mutation (`tests/support/env.ts`)

```ts
export type TempManager = {
  make(prefix: string): string;
  cleanAll(): void;
};

export function createTempManager(): TempManager {
  const dirs: string[] = [];
  return {
    make(prefix: string): string {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
      dirs.push(dir);
      return dir;
    },
    cleanAll(): void {
      for (const dir of dirs.splice(0)) {
        makeWritableRecursive(dir);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

export type HermeticEnvOptions = {
  tmpDir?: string;
  homeDir?: string;
  pathPrefix?: string[];
  gitConfigGlobal?: string;
};

/**
 * Builds a scrubbed environment with GIT_*, GITHUB_*, GH_*, ACTIONS_*, RUNNER_*, AWS_*,
 * WATCHERS_*, COMMIT, and shell-startup vars removed.
 * Pass `undefined` for a key in `extra` to explicitly unset it even if set by defaults.
 */
export function hermeticEnv(
  extra: Record<string, string | undefined> = {},
  options: HermeticEnvOptions = {},
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith("GIT_") ||
      key.startsWith("GITHUB_") ||
      key.startsWith("GH_") ||
      key.startsWith("ACTIONS_") ||
      key.startsWith("RUNNER_") ||
      key.startsWith("AWS_") ||
      key.startsWith("WATCHERS_") ||
      key === "COMMIT" ||
      key === "BASH_ENV" ||
      key === "ENV" ||
      key === "NODE_OPTIONS"
    ) {
      continue;
    }
    base[key] = value;
  }
  const systemPath = process.env["PATH"] ?? "/usr/bin:/bin";
  const pathValue =
    options.pathPrefix && options.pathPrefix.length > 0
      ? `${options.pathPrefix.join(":")}:${systemPath}`
      : systemPath;

  const env: NodeJS.ProcessEnv = {
    ...base,
    PATH: pathValue,
    HOME: options.homeDir ?? tmpdir(),
    TMPDIR: options.tmpDir ?? BASE_TMPDIR,
    GIT_CONFIG_GLOBAL: options.gitConfigGlobal ?? BASE_GIT_CONFIG,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
```

## Pattern 2: Black-box gate scenario through the real CLI in a temp repo (`tests/deploy-infra-gate.test.ts`)

```ts
describe("scripts/infra-gate.mjs", () => {
  const temps = createTempManager();

  afterEach(() => {
    temps.cleanAll();
  });

  function createFixture(awsConfig: FakeAwsConfig = {}) {
    const root = temps.make("infra-gate-");
    const binDir = join(root, "bin");
    const awsState = join(root, "aws-state");
    const fakeAws = installFakeAws(binDir, awsState, awsConfig);
    const gitEnv = hermeticEnv({}, { tmpDir: root, pathPrefix: [binDir] });
    const repo = createBareAndWorkingRepo(root, gitEnv);

    const commit = (files: Record<string, string>, branch = "main") => {
      const sha = repo.commitFiles(files, "fixture");
      repo.push(branch);
      return sha;
    };

    const base = commit({
      [GATE_SCRIPT]: readFileSync(GATE_SCRIPT, "utf8"),
      [INFRA_INPUTS_FILE]: readFileSync(INFRA_INPUTS_FILE, "utf8"),
      ...Object.fromEntries(INFRA_INPUTS.map((input) => [input, "v1\n"])),
      [CODE_FILE]: "v = 1\n",
    });

    const run = (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
      const result = spawnSync(process.execPath, [GATE_SCRIPT, ...args], {
        cwd: repo.work,
        encoding: "utf8",
        env: hermeticEnv(extraEnv, { tmpDir: root, pathPrefix: [binDir] }),
      });
      if (result.error) throw result.error;
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        out: `${result.stdout}${result.stderr}`,
      };
    };

    return { root, repo, base, commit, run, fakeAws, gitEnv };
  }

  describe("stale", () => {
    it("passes at origin/main tip and refuses mismatched, stale, bad-env, and unreachable origin", () => {
      const f = createFixture();
      const tip = f.commit({ [CODE_FILE]: "v = 2\n" });
      const actionsEnv = { COMMIT: tip, GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: "4242" };

      expect(f.run(["stale"], actionsEnv).status).toBe(0);

      // Mismatched checkout vs COMMIT
      const mismatch = f.run(["stale"], { ...actionsEnv, COMMIT: f.base });
      expect(mismatch.status).toBe(1);
      expect(mismatch.out).toContain(`Checked out ${tip}, not deploy commit ${f.base}`);
      expect(mismatch.out).toContain("Route: a code fix");

      // Stale deploy: origin/main moved ahead
      f.commit({ [CODE_FILE]: "v = 3\n" });
      gitExec(f.repo.work, ["checkout", "-q", "--detach", tip], f.gitEnv);
      const stale = f.run(["stale"], actionsEnv);
      expect(stale.status).toBe(1);
      expect(stale.out).toContain("refusing stale deploy");
      expect(stale.out).toContain("Route: nothing to run");

      // Bad CI env -> exit 2
      expect(
        f.run(["stale"], { COMMIT: "short", GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: "1" }).status,
      ).toBe(2);
      expect(f.run(["stale"], { COMMIT: tip, GITHUB_RUN_ID: "1" }).status).toBe(2);
      expect(f.run(["stale"], { COMMIT: tip, GITHUB_REPOSITORY: REPO }).status).toBe(2);

      // Broken origin -> git failure routed to rerun
      gitExec(
        f.repo.work,
        ["remote", "set-url", "origin", join(f.root, "missing-origin.git")],
        f.gitEnv,
      );
      const gitFail = f.run(["stale"], actionsEnv);
      expect(gitFail.status).toBe(1);
      expect(gitFail.out).toContain("Could not read main's tip from origin");
```
