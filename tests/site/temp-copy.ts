// A throwaway copy of the working tree for a browser test that needs its own
// build (the maintenance build in maintenance-build.test.ts). The real tree,
// its dist/ and its Astro data store are never touched.
//
// - Files: the `git ls-files -co --exclude-standard` set, so gitignored output
//   (dist/, .astro/, node_modules/) never comes across.
// - Dependencies: the copy gets a real node_modules/ directory that symlinks
//   every entry of the real one except .astro and .vite, so each copy keeps its
//   own Astro data store and Vite cache.
// - Guard: remove() fails when the real tree's node_modules/.astro/data-store.json
//   changed while the copy existed (its bytes or its mtime). Astro writes that
//   file only for content collections, so until the site has some it checks
//   the file stays absent.
// - Commands: astroBuild() and pwaBuild() run in the copy without colour
//   (CI=true makes Astro colour its error text) and return a CommandResult,
//   the output being stdout then stderr with any escape codes stripped, so
//   tests can match error messages the same way locally and on CI.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { isMissingFile } from "../../src/lib/missing-file.ts";

/**
 * Settles every task before failing, so none outlives the caller's cleanup.
 * One failure is rethrown as it is; several are thrown together as an
 * AggregateError naming `what` failed.
 */
export async function settleAll(
	tasks: readonly Promise<unknown>[],
	what: string,
): Promise<void> {
	const reasons: unknown[] = [];
	for (const result of await Promise.allSettled(tasks)) {
		if (result.status === "rejected") reasons.push(result.reason);
	}
	const [first] = reasons;
	if (reasons.length === 1) throw first;
	if (reasons.length > 1) {
		throw new AggregateError(reasons, `${reasons.length} ${what} failed`);
	}
}

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const REAL_MODULES = join(ROOT, "node_modules");
const DATA_STORE = join(REAL_MODULES, ".astro", "data-store.json");
const PRIVATE_CACHES: ReadonlySet<string> = new Set([".astro", ".vite"]);
const ASTRO_BIN = join(REAL_MODULES, "astro", "bin", "astro.mjs");
const OUTPUT_LIMIT = 64 * 1024 * 1024;
// Vitest exports Vite's test-mode flags into the worker environment. A child
// Astro build must compute its own production flags instead.
const VITE_MODE_FLAGS: ReadonlySet<string> = new Set(["DEV", "PROD", "MODE"]);
// A copy builds with only the switches its caller names, never one the shell
// that runs the tests happens to export.
const BUILD_SWITCHES: ReadonlySet<string> = new Set(["MAINTENANCE_MODE"]);

/** How one command in the copy ended. */
export interface CommandResult {
	/** The command and the copy it ran in, for failure messages. */
	readonly command: string;
	/** The exit code, or null when a signal ended the command. */
	readonly status: number | null;
	/** The signal that ended the command, or null when it exited. */
	readonly signal: NodeJS.Signals | null;
	/** Standard output then standard error, escape codes stripped. */
	readonly output: string;
}

export interface TempCopy {
	readonly dir: string;
	/** Astro build and its integration hooks (Markdown siblings and route manifest included), without the PWA stage. */
	readonly astroBuild: () => CommandResult;
	/** The build's PWA stage (build/recipes/pwa-build.ts), over the copy's dist/. */
	readonly pwaBuild: () => CommandResult;
	/**
	 * Deletes the copy (symlinks are unlinked, never followed), then fails
	 * if the real tree's data store changed while the copy existed.
	 */
	readonly remove: () => Promise<void>;
}

/**
 * The data store's mtime and content digest, or "absent" while the tree has
 * no content collections. Equal fingerprints mean the file was not rewritten,
 * even within one mtime tick.
 */
async function dataStoreFingerprint(): Promise<string> {
	try {
		const [{ mtimeMs }, bytes] = await Promise.all([
			fs.stat(DATA_STORE),
			fs.readFile(DATA_STORE),
		]);
		const digest = createHash("sha256").update(bytes).digest("hex");
		return `mtime ${mtimeMs}, sha256 ${digest}`;
	} catch (error) {
		if (isMissingFile(error)) return "absent";
		throw error;
	}
}

/** `git args` in the real tree; its standard output, or a thrown failure. */
function git(args: readonly string[]): string {
	const result = spawnSync("git", args, {
		cwd: ROOT,
		encoding: "utf8",
		maxBuffer: OUTPUT_LIMIT,
	});
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`, {
			cause: result.error,
		});
	}
	return result.stdout;
}

function workingTreeFiles(): readonly string[] {
	const listed = git([
		"ls-files",
		"-z",
		"--cached",
		"--others",
		"--exclude-standard",
	]);
	return [...new Set(listed.split("\0").filter(Boolean))];
}

async function copyFile(relative: string, dir: string): Promise<void> {
	const target = join(dir, relative);
	await fs.mkdir(dirname(target), { recursive: true });
	try {
		await fs.cp(join(ROOT, relative), target, { verbatimSymlinks: true });
	} catch (error) {
		// A tracked file deleted from the working tree is not part of it.
		if (!isMissingFile(error)) throw error;
	}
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
		"node_modules links",
	);
}

/**
 * The environment commands in a copy run with: `inherited` less Vite's
 * test-mode flags, as a production build of source `commit`, plus the build
 * `switches` the copy was made with (MAINTENANCE_MODE, say). Copies
 * deliberately omit .git, so the commit arrives as GITHUB_SHA, as CI and
 * Vercel supply it.
 */
function copyEnv(
	inherited: NodeJS.ProcessEnv,
	commit: string,
	switches: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
	return {
		...Object.fromEntries(
			Object.entries(inherited).filter(
				([key]) => !(VITE_MODE_FLAGS.has(key) || BUILD_SWITCHES.has(key)),
			),
		),
		...switches,
		// Vitest sets NODE_ENV=test. These isolated builds must reproduce the
		// production output built by the gate, including release notices.
		NODE_ENV: "production",
		GITHUB_SHA: commit,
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
		signal: result.signal,
		output: stripVTControlCharacters(`${result.stdout}${result.stderr}`),
	};
}

/** Throws with the command's output unless it exited 0. */
export function requireSuccess({
	command,
	status,
	signal,
	output,
}: CommandResult): void {
	if (status === 0) return;
	const ending = signal === null ? `exit ${status}` : `killed by ${signal}`;
	throw new Error(`${command} failed (${ending}):\n${output}`);
}

/**
 * A fresh copy of the working tree in a new temporary directory named for
 * `label`, whose commands build with the environment `switches` set.
 */
export async function createTempCopy(
	label: string,
	switches: Readonly<Record<string, string>> = {},
): Promise<TempCopy> {
	// CI names the commit it checked out; a local run builds this checkout's HEAD.
	const { GITHUB_SHA: ciCommit } = process.env;
	const env = copyEnv(
		process.env,
		ciCommit ?? git(["rev-parse", "HEAD"]).trim(),
		switches,
	);
	const before = await dataStoreFingerprint();
	const dir = await fs.mkdtemp(join(tmpdir(), `jsolly-${label}-`));
	try {
		await settleAll(
			workingTreeFiles().map((relative) => copyFile(relative, dir)),
			"file copies",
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
		pwaBuild: () =>
			run(dir, env, "pwa-build", [
				process.execPath,
				"--import",
				"./build/ts-sources.ts",
				"build/recipes/pwa-build.ts",
			]),
		async remove() {
			await fs.rm(dir, { recursive: true, force: true });
			const after = await dataStoreFingerprint();
			if (after !== before) {
				throw new Error(
					`${DATA_STORE} changed while the temp copy existed (${before} -> ${after}); a copy must never write to the real tree.`,
				);
			}
		},
	};
}
