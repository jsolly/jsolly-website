// The recipe app's offline snapshot, assembled from a built site: the app
// shell its service worker installs, a release-bound manifest for each
// recipe's atomic, verified offline save, the saved view's manifest, and the
// worker itself, configured with all of them.
//
// Sans-I/O: the site, the worker's compiler and the digest arrive through the
// ports below, so this module reaches no disk, process or runtime of its own.
// pwa-build.ts binds them for `npm run build`.
import {
	PWA_FILES_PATH,
	PWA_WORKER_PATH,
	RECIPES_PATH,
} from "../../src/components/recipes/constants.ts";
import { retiredRecipePath } from "../../src/components/recipes/recipe-url.ts";
import type { BuildEnv } from "../../src/lib/build-env.ts";
import { fieldsOf } from "../../src/lib/guards.ts";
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
import type { Sha256 } from "./worker/verify.ts";

/**
 * A built site, addressed by file paths relative to its root such as
 * "recipes/index.html". The build only hands it paths inside the site.
 */
export interface SiteFiles {
	/**
	 * Every file under `directory`, as paths relative to the site root;
	 * rejects when the site has no such directory.
	 */
	list(directory: string): Promise<readonly string[]>;
	/** A file's bytes, or undefined when the site has no file at `path`. */
	read(path: string): Promise<Uint8Array<ArrayBuffer> | undefined>;
	/** Writes a file, creating the directories it needs. */
	write(path: string, contents: Uint8Array<ArrayBuffer>): Promise<void>;
}

/** One file of a snapshot, as its manifest lists it. */
type DigestEntry = readonly [path: string, digest: AssetDigest];

/** A manifest file the worker downloads, and the digest it must match. */
interface ManifestFile extends AssetDigest {
	readonly path: string;
}

/** A `RecipeWorkerConfig` as the build serializes it; the worker revives it with `parseWorkerConfig`. */
interface SerializedWorkerConfig {
	readonly cache: string;
	readonly release: ReleaseId;
	readonly assets: readonly DigestEntry[];
	readonly recipeManifests: Readonly<Record<string, ManifestFile>>;
	readonly savedView: ManifestFile;
}

/** Compiles the recipe worker from its source. */
export interface WorkerCompiler {
	/**
	 * The worker's own code, without a configuration. The shell cache hashes
	 * it, so a changed negotiation or cache policy is a new snapshot.
	 */
	policy(): Promise<string>;
	/** The worker script whose one call, `startRecipeWorker(self, config)`, starts the worker with `config`. */
	script(config: SerializedWorkerConfig): Promise<string>;
}

/** What a recipe app build reads and writes through, and digests with. */
export interface SnapshotPorts {
	readonly site: SiteFiles;
	readonly compiler: WorkerCompiler;
	/** The digest the worker verifies each download by. */
	readonly sha256: Sha256;
}

export interface RecipePwa {
	/** The worker's shell cache: the shell prefix and a hash of the worker and everything it installs. */
	readonly cache: string;
	/** The site paths the worker installs as the app shell, in code-unit order. */
	readonly shell: readonly string[];
}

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
const RELEASE_FILE = "/release.json";
const RECIPE_MEDIA = `${RECIPES_PATH}media/`;
const SHARE_IMAGE = "/blog/media/default.webp";
const OFFLINE_DATA = `${RECIPES_PATH}data/offline/`;
const SAVED_VIEW = `${OFFLINE_DATA}_saved-view.json`;
const OFFLINE_API = /^\/_astro\/recipe-offline\.[^/]+\.js$/u;
const SUMMARY_MODULE = /^\/_astro\/recipe-summary\.[^/]+\.js$/u;
const FONT_FILE = /\.[^/.]+\.woff2?$/u;
const INDEX_FILE = /(?<=^|\/)index\.html$/u;
/**
 * A path the build may read or write: "/" and then names made of characters
 * a URL path carries unescaped, none of them "." or "..", with a final "/"
 * for a page. Such a path names its file byte for byte, and only inside the
 * site.
 */
const SITE_PATH = /^(?=\/)(?:\/(?!\.\.?(?:\/|$))[\w.~!$&'()*+,;=:@-]+)*\/?$/u;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const byCodeUnit = (left: string, right: string) =>
	left < right ? -1 : left > right ? 1 : 0;

/**
 * Why the build touches a site path: the recipe app needs it, or the built
 * file at site path `path` names it.
 */
type Referrer =
	| { readonly kind: "app" }
	| { readonly kind: "file"; readonly path: string };

const APP: Referrer = { kind: "app" };

/** A site path the snapshot holds, and the first reason it does. */
type Need = readonly [path: string, by: Referrer];

/** How an error introduces a path that `by` names. */
const naming = (by: Referrer): string =>
	by.kind === "app" ? "the recipe app needs" : `${by.path} names`;

/**
 * The file site path `path` serves, relative to the site root: a page (…/)
 * is its index.html. Throws, naming `by`, for a path that is not a plain
 * path inside the site.
 */
function fileOf(path: string, by: Referrer): string {
	if (!SITE_PATH.test(path))
		throw new Error(
			`pwa-build: ${naming(by)} ${JSON.stringify(path)}, which is not a plain path inside the site`,
		);
	return `${path.slice(1)}${path.endsWith("/") ? "index.html" : ""}`;
}

/** The release `release.json` names; throws unless it is JSON naming a full commit SHA. */
function releaseOf(bytes: Uint8Array): ReleaseId {
	let value: unknown;
	try {
		value = JSON.parse(decoder.decode(bytes));
	} catch (error) {
		throw new Error(
			`pwa-build: release.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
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
	 * The bytes at site path `path`, which `by` names. The error for a missing
	 * file or a path outside the site names both. A file is read once, so when
	 * several files name a missing one, the error names the first to ask.
	 */
	read(path: string, by: Referrer): Promise<Uint8Array<ArrayBuffer>>;
	/** The digest a manifest records for `bytes`. */
	describe(bytes: Uint8Array<ArrayBuffer>): Promise<AssetDigest>;
}

/** A reader that reads each file once and digests each byte string once; every build makes its own. */
function buildReader({ site, sha256 }: SnapshotPorts): BuildReader {
	const files = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
	const digests = new WeakMap<Uint8Array, Promise<AssetDigest>>();
	return {
		read(path, by) {
			const file = fileOf(path, by);
			const known = files.get(path);
			if (known !== undefined) return known;
			const contents = site.read(file).then((bytes) => {
				if (bytes === undefined)
					throw new Error(
						`pwa-build: ${naming(by)} ${path}, which the build does not contain`,
					);
				return bytes;
			});
			files.set(path, contents);
			return contents;
		},
		describe(bytes) {
			const known = digests.get(bytes);
			if (known !== undefined) return known;
			const digest = sha256(bytes).then((hex) => ({
				sha256: hex,
				size: bytes.byteLength,
			}));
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
	readonly ports: SnapshotPorts;
	readonly reader: BuildReader;
	readonly assetPin: string | undefined;
	readonly release: ReleaseId;
}

/** Site path → bytes, for the files one snapshot holds. */
type SnapshotFiles = ReadonlyMap<string, Uint8Array<ArrayBuffer>>;

/** What the recipe app itself needs: each of `paths`. */
const appNeeds = (paths: Iterable<string>): Need[] =>
	Array.from(paths, (path) => [path, APP] as const);

/** The site paths `references` name, each needed by the file that names it. */
const namedBy = (
	{ assetPin }: Build,
	references: readonly Reference[],
): Need[] =>
	references.flatMap((reference) => {
		const path = sitePath(reference, assetPin);
		return path === null
			? []
			: [[path, { kind: "file", path: reference.base }] as const];
	});

/**
 * `files` and every file `needs` asks for, and the files those name in turn,
 * one breadth-first round per call. The worker is never part of its own
 * snapshot: the client script names it, and a copied build may already hold
 * an older one.
 */
async function collect(
	build: Build,
	needs: readonly Need[],
	graph: ScriptGraph,
	files: SnapshotFiles = new Map(),
): Promise<SnapshotFiles> {
	const fresh = new Map<string, Referrer>();
	for (const [path, by] of needs)
		if (path !== PWA_WORKER_PATH && !files.has(path) && !fresh.has(path))
			fresh.set(path, by);
	if (fresh.size === 0) return files;
	const known = [...fresh.keys(), ...files.keys()];
	const read = await Promise.all(
		[...fresh]
			.filter(([path]) => !isFallbackFont(path, known))
			.map(
				async ([path, by]) =>
					[path, await build.reader.read(path, by)] as const,
			),
	);
	return collect(
		build,
		read.flatMap(([path, contents]) =>
			namedBy(build, fileReferences(path, contents, graph)),
		),
		graph,
		new Map([...files, ...read]),
	);
}

/** A manifest's file list: each of `files`, in code-unit order of path, with its digest. */
const digestList = (
	files: SnapshotFiles,
	reader: BuildReader,
): Promise<DigestEntry[]> =>
	Promise.all(
		[...files]
			.sort(([left], [right]) => byCodeUnit(left, right))
			.map(
				async ([path, contents]) =>
					[path, await reader.describe(contents)] as const,
			),
	);

/** Writes `manifest` as JSON at site path `path`; resolves the descriptor the worker verifies it by. */
async function writeManifest(
	{ ports, reader }: Build,
	path: string,
	manifest: Readonly<Record<string, unknown>>,
): Promise<ManifestFile> {
	const contents = encoder.encode(JSON.stringify(manifest));
	await ports.site.write(fileOf(path, APP), contents);
	return { path, ...(await reader.describe(contents)) };
}

/**
 * Writes the worker for `shell`, named by a cache that hashes the worker's
 * own code, the shell and every manifest it verifies saves against.
 */
async function writeWorker(
	{ ports, reader, release }: Build,
	shell: SnapshotFiles,
	recipeManifests: Readonly<Record<string, ManifestFile>>,
	savedView: ManifestFile,
): Promise<RecipePwa> {
	const assets = await digestList(shell, reader);
	const snapshot = JSON.stringify({ assets, recipeManifests, savedView });
	const hash = await ports.sha256(
		encoder.encode(`${await ports.compiler.policy()}\n${snapshot}`),
	);
	const cache = `${SHELL_PREFIX}${hash.slice(0, 20)}`;
	const worker = await ports.compiler.script({
		cache,
		release,
		assets,
		recipeManifests,
		savedView,
	});
	await ports.site.write(fileOf(PWA_WORKER_PATH, APP), encoder.encode(worker));
	return { cache, shell: assets.map(([path]) => path) };
}

/**
 * Writes the recipe worker, each recipe's offline manifest and the saved
 * view's manifest into `ports.site`, and returns the worker's cache and shell.
 * `assetPin` is the `?dpl=` pin generated assets carry (BuildEnv.assetPin).
 * Throws when release.json names no release, when the landing page links no
 * recipe app manifest, when /_astro/ holds no offline API module, when a page
 * or file names a path outside the site or a file the build does not contain,
 * or on an unexpected asset pin.
 */
export async function buildRecipePwa(
	ports: SnapshotPorts,
	{ assetPin }: Pick<BuildEnv, "assetPin">,
): Promise<RecipePwa> {
	const { site } = ports;
	const reader = buildReader(ports);
	const build: Build = {
		ports,
		reader,
		assetPin,
		release: releaseOf(await reader.read(RELEASE_FILE, APP)),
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
				...pageReferences(decoder.decode(await reader.read(page, APP)), page),
			})),
	);
	if (!pages.find(({ page }) => page === RECIPES_PATH)?.linksApp)
		throw new Error(
			`pwa-build: ${RECIPES_PATH} links no ${APP_MANIFEST}; RecipeLayout should add it.`,
		);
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
					...appNeeds([page]),
					...namedBy(
						build,
						references.filter(
							({ value }) =>
								!value.startsWith(RECIPE_MEDIA) && value !== SHARE_IMAGE,
						),
					),
				]),
			// Icons are named by the manifest JSON, not an HTML resource attribute.
			...appNeeds(local.filter((path) => path.startsWith(PWA_FILES_PATH))),
			...appNeeds(offlineApi),
		],
		"static",
	);

	// Saving includes the shell's deferred controls and print tools. The
	// install graph above stays static-only; following the saved graph here
	// also covers future lazy controls without naming generated chunks.
	const savedTools = await collect(
		build,
		appNeeds([
			...[...shell.keys()].filter((path) => path.endsWith(".js")),
			...modules.filter((path) => SUMMARY_MODULE.test(path)),
		]),
		"dynamic",
	);
	const savedView = await writeManifest(build, SAVED_VIEW, {
		schemaVersion: 1,
		release: build.release,
		assets: await digestList(
			new Map([...savedTools].filter(([path]) => !shell.has(path))),
			reader,
		),
	});

	const recipePages = pages.flatMap(({ page, references }) => {
		const id = page.slice(RECIPES_PATH.length, -1);
		return !id || LIBRARY_IDS.has(id) || retiredRecipePath(id) !== null
			? []
			: [{ id, page, references }];
	});
	// Each recipe's graph is its own, so the recipes collect side by side; the
	// manifests keep page order, which the worker's cache hashes.
	const recipeManifests = Object.fromEntries(
		await Promise.all(
			recipePages.map(async ({ id, page, references }) => {
				const images = references
					.map(({ value }) => value)
					.filter((value) => value.startsWith(RECIPE_MEDIA));
				const [image] = images;
				const recipeFiles = await collect(
					build,
					[
						...appNeeds([page, `${RECIPES_PATH}data/packs/${id}.json`]),
						...namedBy(
							build,
							references.filter(
								({ value }) =>
									!value.startsWith(RECIPE_MEDIA) || value === image,
							),
						),
					],
					"dynamic",
					savedTools,
				);
				const manifest = await writeManifest(
					build,
					`${OFFLINE_DATA}${id}.json`,
					{
						schemaVersion: 1,
						id,
						release: build.release,
						image,
						imagePaths: [...new Set(images)],
						assets: await digestList(recipeFiles, reader),
					},
				);
				return [id, manifest] as const;
			}),
		),
	);
	return writeWorker(build, shell, recipeManifests, savedView);
}
