// Writes the recipe app's offline snapshot into dist/: the service worker
// dist/recipes/service-worker.js, which the recipe pages register with scope
// /recipes/ (plan §1.6), and the manifests it verifies saves against. It runs
// in `npm run build` after Astro and Markdown generation, so the snapshot
// covers the HTML as served. pwa-snapshot.ts assembles it; this entry binds
// that core's ports to the disk, esbuild and Web Crypto.
//
// A maintenance build (MAINTENANCE_MODE=true) writes no worker: installed
// workers then get a 404 on their update check, which leaves them and their
// caches as they were, instead of precaching the maintenance page.
//
//   node build/recipes/pwa-build.ts
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { type BuildOptions, build as esbuild } from "esbuild";
import { PWA_WORKER_PATH } from "../../src/components/recipes/constants.ts";
import { readBuildEnv } from "../../src/lib/build-env.ts";
import type { Logger } from "../../src/lib/ports.ts";
import {
	buildRecipePwa,
	type SiteFiles,
	type SnapshotPorts,
	type WorkerCompiler,
} from "./pwa-snapshot.ts";
import { subtleSha256 } from "./worker/verify.ts";

const USAGE =
	"usage: node build/recipes/pwa-build.ts (it takes no arguments; it reads dist/)";
const WORKER_FILE = "service-worker.ts";
const WORKER_SOURCE = fileURLToPath(new URL(WORKER_FILE, import.meta.url));

/** The minified browser bundle esbuild `options` describe. */
async function bundle(options: BuildOptions): Promise<string> {
	const { outputFiles } = await esbuild({
		...options,
		bundle: true,
		minify: true,
		write: false,
		platform: "browser",
	});
	const [output, ...extra] = outputFiles;
	if (output === undefined || extra.length > 0)
		throw new Error(
			`pwa-build: esbuild wrote ${outputFiles.length} files for the recipe worker, not one`,
		);
	return output.text;
}

/** The recipe worker as esbuild compiles it from service-worker.ts. */
export const esbuildWorker: WorkerCompiler = {
	policy: () => bundle({ entryPoints: [WORKER_SOURCE], format: "esm" }),
	script: (config) =>
		bundle({
			stdin: {
				contents: [
					`import { startRecipeWorker } from "./${WORKER_FILE}";`,
					`startRecipeWorker(self, ${JSON.stringify(config)});`,
				].join("\n"),
				resolveDir: dirname(WORKER_SOURCE),
				sourcefile: "recipe-worker-entry.js",
			},
			format: "iife",
		}),
};

const isMissing = (error: unknown): boolean =>
	error instanceof Error && "code" in error && error.code === "ENOENT";

/** The built site in the directory `root` on disk. */
function siteDirectory(root: string): SiteFiles {
	return {
		async list(directory) {
			const entries = await readdir(join(root, directory), {
				recursive: true,
				withFileTypes: true,
			});
			return entries
				.filter((entry) => entry.isFile())
				.map((entry) => relative(root, join(entry.parentPath, entry.name)));
		},
		async read(path) {
			try {
				return await readFile(join(root, path));
			} catch (error) {
				if (isMissing(error)) return;
				throw error;
			}
		},
		async write(path, contents) {
			const file = join(root, path);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, contents);
		},
	};
}

/** The ports a build of the site in directory `root` on disk runs on. */
export const nodeSnapshotPorts = (root: string): SnapshotPorts => ({
	site: siteDirectory(root),
	compiler: esbuildWorker,
	sha256: subtleSha256(crypto.subtle),
});

export interface PwaBuildDeps {
	/** Where the site, which the page build wrote, is read and written. */
	readonly ports: SnapshotPorts;
	readonly env: Parameters<typeof readBuildEnv>[0];
	readonly log: Pick<Logger, "info">;
}

/**
 * Builds the recipe worker into the site, or none for a maintenance build.
 * Resolves the exit code, 0; every failure rejects.
 */
export async function main(
	argv: readonly string[],
	{ ports, env, log }: PwaBuildDeps,
): Promise<0> {
	if (argv.length > 0) throw new Error(USAGE);
	const { maintenance, assetPin } = readBuildEnv(env);
	if (maintenance) {
		log.info("Maintenance build: no recipe service worker written.");
		return 0;
	}
	const { cache, shell } = await buildRecipePwa(ports, { assetPin });
	log.info(`Wrote ${PWA_WORKER_PATH}: ${cache}, ${shell.length} files.`);
	return 0;
}

if (import.meta.main)
	process.exitCode = await main(process.argv.slice(2), {
		ports: nodeSnapshotPorts(
			fileURLToPath(new URL("../../dist", import.meta.url)),
		),
		env: process.env,
		log: console,
	});
