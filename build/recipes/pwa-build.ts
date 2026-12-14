// Writes the recipe app's service worker, dist/recipes/service-worker.js,
// which the recipe pages register with scope /recipes/ (plan §1.6). It runs in
// `npm run build` after Astro and Markdown generation, so the snapshot covers
// the HTML as served.
//
// Installation downloads only the app shell. Each opened recipe gets a
// release-bound manifest for an atomic, verified offline save at runtime.
//
// A maintenance build (MAINTENANCE_MODE=true) writes no worker: installed
// workers then get a 404 on their update check, which leaves them and their
// caches as they were, instead of precaching the maintenance page. Any other
// build whose landing page links no recipe app manifest fails, since its
// worker would precache pages that cannot install the app.
//
//   node build/recipes/pwa-build.ts
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { type BuildOptions, build as esbuild } from "esbuild";
import {
	PWA_FILES_PATH,
	PWA_WORKER_PATH,
	RECIPES_PATH,
} from "../../src/components/recipes/constants.ts";
import { retiredRecipePath } from "../../src/components/recipes/recipe-url.ts";
import { type BuildEnv, readBuildEnv } from "../../src/lib/build-env.ts";
import { fieldsOf } from "../../src/lib/guards.ts";
import type { Logger } from "../../src/lib/ports.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";
import {
	APP_MANIFEST,
	fileReferences,
	pageReferences,
	type Reference,
	type ScriptGraph,
	sitePath,
} from "./pwa-references.ts";
import type { AssetDigest } from "./worker/config.ts";
import { SHELL_PREFIX } from "./worker/snapshots.ts";

/**
 * A built site, addressed by file paths relative to its root such as
 * "recipes/index.html". `siteDirectory` binds one on disk.
 */
export interface SiteFiles {
	/**
	 * Every file under `directory`, as paths relative to the site root;
	 * rejects when the site has no such directory.
	 */
	list(directory: string): Promise<readonly string[]>;
	/** A file's bytes, or undefined when the site has no file at `path`. */
	read(path: string): Promise<Uint8Array | undefined>;
	/** Writes a file, creating the directories it needs. */
	write(path: string, contents: Uint8Array): Promise<void>;
}

export interface RecipePwa {
	/** The worker's shell cache: the shell prefix and a hash of the worker and everything it installs. */
	readonly cache: string;
	/** The site paths the worker installs as the app shell, in code-unit order. */
	readonly shell: readonly string[];
}

/** One file of a snapshot, as its manifest lists it. */
type DigestEntry = readonly [path: string, digest: AssetDigest];

/** A manifest file the worker downloads, and the digest it must match. */
interface ManifestFile extends AssetDigest {
	readonly path: string;
}

const USAGE =
	"usage: node build/recipes/pwa-build.ts (it takes no arguments; it reads dist/)";
const WORKER_FILE = "service-worker.ts";
const WORKER_SOURCE = fileURLToPath(new URL(WORKER_FILE, import.meta.url));
const SHELL_PAGES: ReadonlySet<string> = new Set([
	RECIPES_PATH,
	`${RECIPES_PATH}saved/`,
]);
/** Library pages under /recipes/ that are not a recipe. */
const LIBRARY_IDS: ReadonlySet<string> = new Set([
	"all",
	"meals",
	"smoothies",
	"saved",
]);
/** The base of the references the build starts from rather than reads in a file. */
const ROOT = "/";
const RECIPE_MEDIA = `${RECIPES_PATH}media/`;
const SHARE_IMAGE = "/blog/media/default.webp";
const OFFLINE_DATA = `${RECIPES_PATH}data/offline/`;
const SAVED_VIEW = `${OFFLINE_DATA}_saved-view.json`;
const OFFLINE_API = /^\/_astro\/recipe-offline\.[^/]+\.js$/u;
const SUMMARY_MODULE = /^\/_astro\/recipe-summary\.[^/]+\.js$/u;
const FONT_FILE = /\.[^/.]+\.woff2?$/u;
const INDEX_FILE = /(?<=^|\/)index\.html$/u;

const byCodeUnit = (left: string, right: string) =>
	left < right ? -1 : left > right ? 1 : 0;

/** The file a site path serves: a page (…/) is its index.html. */
const fileOf = (path: string): string =>
	`${path.slice(1)}${path.endsWith("/") ? "index.html" : ""}`;

const encode = (value: unknown): Uint8Array =>
	new TextEncoder().encode(JSON.stringify(value));

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** The release `release.json` names; throws unless it names a full commit SHA. */
function releaseOf(bytes: Uint8Array): ReleaseId {
	const value: unknown = JSON.parse(decode(bytes));
	const { sha } = fieldsOf(value);
	if (!isReleaseId(sha))
		throw new Error(
			`pwa-build: release.json names no full release SHA: ${JSON.stringify(sha)}`,
		);
	return sha;
}

/** One build's view of the site it reads, which the build never rewrites. */
interface BuildReader {
	/**
	 * The bytes at site path `path`. `referrer` is the file that names it, or
	 * ROOT for a file the build itself needs; the error for a missing file
	 * names both.
	 */
	read(path: string, referrer: string): Promise<Uint8Array>;
	/** The digest a manifest records for `bytes`. */
	describe(bytes: Uint8Array): AssetDigest;
}

/** A reader that reads each file once and digests each byte string once; every build makes its own. */
function buildReader(site: SiteFiles): BuildReader {
	const files = new Map<string, Promise<Uint8Array>>();
	const digests = new WeakMap<Uint8Array, AssetDigest>();
	return {
		read(path, referrer) {
			const known = files.get(path);
			if (known !== undefined) return known;
			const contents = site.read(fileOf(path)).then((bytes) => {
				if (bytes === undefined)
					throw new Error(
						`pwa-build: ${referrer === ROOT ? "the recipe app needs" : `${referrer} names`} ${path}, which the build does not contain`,
					);
				return bytes;
			});
			files.set(path, contents);
			return contents;
		},
		describe(bytes) {
			const known = digests.get(bytes);
			if (known !== undefined) return known;
			const digest = {
				sha256: createHash("sha256").update(bytes).digest("hex"),
				size: bytes.byteLength,
			};
			digests.set(bytes, digest);
			return digest;
		},
	};
}

/** Whether the snapshot can skip `path`: a WOFF font whose WOFF2 encoding it already has. Every browser this worker runs in reads WOFF2. */
function isFallbackFont(path: string, paths: Iterable<string>): boolean {
	if (!path.endsWith(".woff")) return false;
	const stem = path.replace(FONT_FILE, "");
	for (const other of paths)
		if (other.endsWith(".woff2") && other.replace(FONT_FILE, "") === stem)
			return true;
	return false;
}

/** What every step of one build shares. */
interface Build {
	readonly site: SiteFiles;
	readonly reader: BuildReader;
	readonly assetPin: string | undefined;
	readonly release: ReleaseId;
}

/**
 * The files `start` names, and the files they name in turn, added to `seed`
 * (site path → bytes). The worker is never part of its own snapshot: the
 * client script names it, and a copied build may already hold an older one.
 */
async function collect(
	{ reader, assetPin }: Build,
	start: readonly Reference[],
	graph: ScriptGraph,
	seed: ReadonlyMap<string, Uint8Array> = new Map(),
): Promise<Map<string, Uint8Array>> {
	const files = new Map(seed);
	let references = start;
	while (references.length > 0) {
		const named = new Map<string, string>();
		for (const reference of references) {
			const path = sitePath(reference, assetPin);
			if (
				path !== null &&
				path !== PWA_WORKER_PATH &&
				!files.has(path) &&
				!named.has(path)
			)
				named.set(path, reference.base);
		}
		const known = [...named.keys(), ...files.keys()];
		// biome-ignore lint/performance/noAwaitInLoops: each round reads the files the previous round named.
		const read = await Promise.all(
			[...named]
				.filter(([path]) => !isFallbackFont(path, known))
				.map(
					async ([path, referrer]) =>
						[path, await reader.read(path, referrer)] as const,
				),
		);
		for (const [path, contents] of read) files.set(path, contents);
		references = read.flatMap(([path, contents]) =>
			fileReferences(path, contents, graph),
		);
	}
	return files;
}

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

/** `files` as [path, bytes] pairs in code-unit order of path. */
const sortedFiles = (
	files: Iterable<readonly [string, Uint8Array]>,
): (readonly [string, Uint8Array])[] =>
	[...files].sort(([left], [right]) => byCodeUnit(left, right));

/** A manifest's file list: each of `files`, in path order, with its digest. */
const digestList = (
	files: Iterable<readonly [string, Uint8Array]>,
	reader: BuildReader,
): DigestEntry[] =>
	sortedFiles(files).map(([path, contents]) => [
		path,
		reader.describe(contents),
	]);

/** Writes `manifest` as JSON at site path `path`; resolves the descriptor the worker verifies it by. */
async function writeManifest(
	{ site, reader }: Build,
	path: string,
	manifest: Readonly<Record<string, unknown>>,
): Promise<ManifestFile> {
	const contents = encode(manifest);
	await site.write(fileOf(path), contents);
	return { path, ...reader.describe(contents) };
}

/**
 * Writes the worker for `shell`, named by a cache that hashes its own policy,
 * the shell and every manifest it verifies saves against.
 */
async function writeWorker(
	{ site, reader, release }: Build,
	shell: ReadonlyMap<string, Uint8Array>,
	recipeManifests: Readonly<Record<string, ManifestFile>>,
	savedView: ManifestFile,
): Promise<RecipePwa> {
	const shellFiles = sortedFiles(shell);
	const shellPaths = shellFiles.map(([path]) => path);
	const hash = createHash("sha256");
	// A changed negotiation or cache policy is a new snapshot too.
	hash.update(await bundle({ entryPoints: [WORKER_SOURCE], format: "esm" }));
	hash.update(
		JSON.stringify({
			assets: shellPaths,
			recipeManifests,
			savedViewManifest: savedView,
		}),
	);
	for (const [path, contents] of shellFiles) hash.update(path).update(contents);
	const cache = `${SHELL_PREFIX}${hash.digest("hex").slice(0, 20)}`;
	// The worker's configuration (RecipeWorkerConfig, in its serialized form)
	// is the argument of the one call its bundled entry makes;
	// startRecipeWorker validates it before handling any event.
	const config = {
		cache,
		release,
		assets: digestList(shellFiles, reader),
		recipeManifests,
		savedView,
	};
	const worker = await bundle({
		stdin: {
			contents: [
				`import { startRecipeWorker } from "./${WORKER_FILE}";`,
				`startRecipeWorker(self, ${JSON.stringify(config)});`,
			].join("\n"),
			resolveDir: dirname(WORKER_SOURCE),
			sourcefile: "recipe-worker-entry.js",
		},
		format: "iife",
	});
	await site.write(fileOf(PWA_WORKER_PATH), new TextEncoder().encode(worker));
	return { cache, shell: shellPaths };
}

/**
 * Writes the recipe worker, each recipe's offline manifest and the saved
 * view's manifest into `site`, and returns the worker's cache and shell.
 * `assetPin` is the `?dpl=` pin generated assets carry (BuildEnv.assetPin).
 * Throws when the landing page links no recipe app manifest, when /_astro/
 * holds no offline API module, when a page or file names one the build does
 * not contain, or on an unexpected asset pin.
 */
export async function buildRecipePwa(
	site: SiteFiles,
	{ assetPin }: Pick<BuildEnv, "assetPin">,
): Promise<RecipePwa> {
	const reader = buildReader(site);
	const build: Build = {
		site,
		reader,
		assetPin,
		release: releaseOf(await reader.read("/release.json", ROOT)),
	};
	// Every file under /recipes/, a page (…/index.html) as its …/ path.
	const local = (await site.list(RECIPES_PATH.slice(1, -1)))
		.map((file) => `/${file.replace(INDEX_FILE, "")}`)
		.sort(byCodeUnit);
	const pages = await Promise.all(
		local
			.filter((path) => path.endsWith("/"))
			.map(async (page) => ({
				page,
				...pageReferences(decode(await reader.read(page, ROOT)), page),
			})),
	);
	if (!pages.find(({ page }) => page === RECIPES_PATH)?.linksApp)
		throw new Error(
			`pwa-build: ${RECIPES_PATH} links no ${APP_MANIFEST}; RecipeLayout should add it.`,
		);
	const fromRoot = (paths: Iterable<string>): Reference[] =>
		[...paths].map((value) => ({ value, base: ROOT }));
	const modules = (await site.list("_astro")).map((file) => `/${file}`);
	const offlineApi = modules.filter((path) => OFFLINE_API.test(path));
	if (offlineApi.length === 0)
		throw new Error(
			"pwa-build: /_astro/ holds no recipe offline API module (recipe-offline.*.js), which the app shell needs to save recipes",
		);

	const shell = await collect(
		build,
		[
			...pages
				.filter(({ page }) => SHELL_PAGES.has(page))
				.flatMap(({ page, references }) => [
					...fromRoot([page]),
					...references.filter(
						({ value }) =>
							!value.startsWith(RECIPE_MEDIA) && value !== SHARE_IMAGE,
					),
				]),
			// Icons are named by the manifest JSON, not an HTML resource attribute.
			...fromRoot(local.filter((path) => path.startsWith(PWA_FILES_PATH))),
			...fromRoot(offlineApi),
		],
		"static",
	);

	// Saving includes the shell's deferred controls and print tools. The
	// install graph above stays static-only; following the saved graph here
	// also covers future lazy controls without naming generated chunks.
	const savedTools = await collect(
		build,
		fromRoot([
			...[...shell.keys()].filter((path) => path.endsWith(".js")),
			...modules.filter((path) => SUMMARY_MODULE.test(path)),
		]),
		"dynamic",
	);
	const savedView = await writeManifest(build, SAVED_VIEW, {
		schemaVersion: 1,
		release: build.release,
		assets: digestList(
			[...savedTools].filter(([path]) => !shell.has(path)),
			reader,
		),
	});

	const recipeManifests: Record<string, ManifestFile> = {};
	for (const { page, references } of pages) {
		const id = page.slice(RECIPES_PATH.length, -1);
		if (!id || LIBRARY_IDS.has(id) || retiredRecipePath(id) !== null) continue;
		const images = references
			.map(({ value }) => value)
			.filter((value) => value.startsWith(RECIPE_MEDIA));
		const [image] = images;
		// biome-ignore lint/performance/noAwaitInLoops: collect each independent recipe graph before serializing its manifest.
		const recipeFiles = await collect(
			build,
			[
				...fromRoot([page, `${RECIPES_PATH}data/packs/${id}.json`]),
				...references.filter(
					({ value }) => !value.startsWith(RECIPE_MEDIA) || value === image,
				),
			],
			"dynamic",
			savedTools,
		);
		recipeManifests[id] = await writeManifest(
			build,
			`${OFFLINE_DATA}${id}.json`,
			{
				schemaVersion: 1,
				id,
				release: build.release,
				image,
				imagePaths: [...new Set(images)],
				assets: digestList(recipeFiles, reader),
			},
		);
	}
	return writeWorker(build, shell, recipeManifests, savedView);
}

const isMissing = (error: unknown): boolean =>
	error instanceof Error && "code" in error && error.code === "ENOENT";

/** The built site in the directory `root` on disk. */
export function siteDirectory(root: string): SiteFiles {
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

export interface PwaBuildDeps {
	/** The built site, which `astro build` wrote. */
	readonly site: SiteFiles;
	readonly env: Parameters<typeof readBuildEnv>[0];
	readonly log: Pick<Logger, "info">;
}

/**
 * Builds the recipe worker into `site`, or none for a maintenance build.
 * Resolves the exit code, 0; every failure rejects.
 */
export async function main(
	argv: readonly string[],
	{ site, env, log }: PwaBuildDeps,
): Promise<0> {
	if (argv.length > 0) throw new Error(USAGE);
	const { maintenance, assetPin } = readBuildEnv(env);
	if (maintenance) {
		log.info("Maintenance build: no recipe service worker written.");
		return 0;
	}
	const { cache, shell } = await buildRecipePwa(site, { assetPin });
	log.info(`Wrote ${PWA_WORKER_PATH}: ${cache}, ${shell.length} files.`);
	return 0;
}

if (import.meta.main)
	process.exitCode = await main(process.argv.slice(2), {
		site: siteDirectory(fileURLToPath(new URL("../../dist", import.meta.url))),
		env: process.env,
		log: console,
	});
