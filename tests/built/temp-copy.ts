// A throwaway copy of the working tree for built tests that need their own
// build (the maintenance build in maintenance-build.test.ts and the
// PagesCMS-shaped posts in blog-content-contracts.test.ts). The real tree,
// its dist/ and its Astro data store are never touched.
//
// - Files: the `git ls-files -co --exclude-standard` set, so gitignored output
//   (dist/, .astro/, node_modules/) never comes across.
// - Dependencies: the copy gets a real node_modules/ directory that symlinks
//   every entry of the real one except .astro and .vite, so each copy keeps its
//   own Astro data store and Vite cache.
// - Guard: remove() fails when the real tree's node_modules/.astro/data-store.json
//   changed while the copy existed. Astro writes that file only for content
//   collections, so until the site has some it checks the file stays absent.
// - Commands: astroBuild() and npmRun() run in the copy without colour
//   (CI=true makes Astro colour its error text) and return a CommandResult,
//   the output being stdout then stderr with any escape codes stripped, so
//   tests can match error messages the same way locally and on CI.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const REAL_MODULES = join(ROOT, "node_modules");
const DATA_STORE = join(REAL_MODULES, ".astro", "data-store.json");
const PRIVATE_CACHES: ReadonlySet<string> = new Set([".astro", ".vite"]);
const ASTRO_BIN = join(REAL_MODULES, "astro", "bin", "astro.mjs");
const OUTPUT_LIMIT = 64 * 1024 * 1024;
// Vitest exports Vite's test-mode flags into the worker environment. A child
// Astro build must compute its own production flags instead.
const VITE_MODE_FLAGS: ReadonlySet<string> = new Set(["DEV", "PROD", "MODE"]);

/** How one command in the copy ended. */
export interface CommandResult {
	/** The command and the copy it ran in, for failure messages. */
	readonly command: string;
	readonly status: number | null;
	/** Standard output then standard error, escape codes stripped. */
	readonly output: string;
}

export interface TempCopy {
	readonly dir: string;
	/** Astro build and its integration hooks (Markdown siblings and route manifest included), without the PWA stage. */
	readonly astroBuild: () => CommandResult;
	/** `npm run <script>` in the copy. */
	readonly npmRun: (script: string) => CommandResult;
	/**
	 * Deletes the copy (symlinks are unlinked, never followed), then fails
	 * if the real tree's data store changed while the copy existed.
	 */
	readonly remove: () => Promise<void>;
}

const isMissing = (error: unknown): boolean =>
	error instanceof Error && "code" in error && error.code === "ENOENT";

/** The data store's mtime, or null while the tree has no content collections. */
async function dataStoreMtime(): Promise<number | null> {
	try {
		return (await fs.stat(DATA_STORE)).mtimeMs;
	} catch (error) {
		if (isMissing(error)) return null;
		throw error;
	}
}

function workingTreeFiles(): readonly string[] {
	const listed = spawnSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
		{ cwd: ROOT, encoding: "utf8", maxBuffer: OUTPUT_LIMIT },
	);
	if (listed.status !== 0) {
		throw new Error(`git ls-files failed: ${listed.stderr}`, {
			cause: listed.error,
		});
	}
	return [...new Set(listed.stdout.split("\0").filter(Boolean))];
}

async function copyFile(relative: string, dir: string): Promise<void> {
	const target = join(dir, relative);
	await fs.mkdir(dirname(target), { recursive: true });
	try {
		await fs.cp(join(ROOT, relative), target, { verbatimSymlinks: true });
	} catch (error) {
		// A tracked file deleted from the working tree is not part of it.
		if (!isMissing(error)) throw error;
	}
}

/** Settles every task, then rethrows the first failure, so no write outlives a cleanup. */
async function settleAll(tasks: readonly Promise<void>[]): Promise<void> {
	const failure = (await Promise.allSettled(tasks)).find(
		(result) => result.status === "rejected",
	);
	if (failure) throw failure.reason;
}

async function linkModules(dir: string): Promise<void> {
	const modules = join(dir, "node_modules");
	await fs.mkdir(modules);
	const entries = await fs.readdir(REAL_MODULES);
	await settleAll(
		entries
			.filter((entry) => !PRIVATE_CACHES.has(entry))
			.map((entry) =>
				fs.symlink(join(REAL_MODULES, entry), join(modules, entry)),
			),
	);
}

/**
 * The environment commands in a copy run with: `inherited` less Vite's
 * test-mode flags, as a production build. Copies deliberately omit .git, so
 * the source commit comes from GITHUB_SHA when CI sets it, else from this
 * checkout, as CI and Vercel supply it.
 */
function copyEnv(inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const { GITHUB_SHA: commit } = inherited;
	return {
		...Object.fromEntries(
			Object.entries(inherited).filter(([key]) => !VITE_MODE_FLAGS.has(key)),
		),
		// Vitest sets NODE_ENV=test. These isolated builds must reproduce the
		// production output built by the gate, including release notices.
		NODE_ENV: "production",
		GITHUB_SHA:
			commit ??
			execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: ROOT,
				encoding: "utf8",
			}).trim(),
		NO_COLOR: "1",
		FORCE_COLOR: "0",
	};
}

/** Runs `file args` in `dir` with `env`; see Commands above. */
function run(
	dir: string,
	env: NodeJS.ProcessEnv,
	command: string,
	[file, ...args]: readonly [string, ...string[]],
): CommandResult {
	const result = spawnSync(file, args, {
		cwd: dir,
		encoding: "utf8",
		maxBuffer: OUTPUT_LIMIT,
		env,
	});
	if (result.error) throw result.error;
	return {
		command: `${command} in ${dir}`,
		status: result.status,
		output: stripVTControlCharacters(`${result.stdout}${result.stderr}`),
	};
}

/** Throws with the command's output unless it exited 0. */
export function requireSuccess({
	command,
	status,
	output,
}: CommandResult): void {
	if (status !== 0) {
		throw new Error(`${command} failed (exit ${status}):\n${output}`);
	}
}

/** A fresh copy of the working tree in a new temporary directory named for `label`. */
export async function createTempCopy(label: string): Promise<TempCopy> {
	const env = copyEnv(process.env);
	const before = await dataStoreMtime();
	const dir = await fs.mkdtemp(join(tmpdir(), `jsolly-${label}-`));
	try {
		await settleAll(
			workingTreeFiles().map((relative) => copyFile(relative, dir)),
		);
		await linkModules(dir);
	} catch (error) {
		await fs.rm(dir, { recursive: true, force: true });
		throw error;
	}
	return {
		dir,
		astroBuild: () =>
			run(dir, env, "astro build", [process.execPath, ASTRO_BIN, "build"]),
		npmRun: (script) =>
			run(dir, env, `npm run ${script}`, ["npm", "run", script]),
		async remove() {
			await fs.rm(dir, { recursive: true, force: true });
			const after = await dataStoreMtime();
			if (after !== before) {
				throw new Error(
					`${DATA_STORE} changed while the temp copy existed (mtime ${before} -> ${after}); a copy must never write to the real tree.`,
				);
			}
		},
	};
}
