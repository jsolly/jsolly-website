import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { z } from "zod";
import { main, nodeSnapshotPorts } from "../../build/recipes/pwa-build.ts";
import {
	buildRecipePwa,
	type SiteFiles,
	type SnapshotPorts,
	type WorkerCompiler,
} from "../../build/recipes/pwa-snapshot.ts";
import { subtleSha256 } from "../../build/recipes/worker/verify.ts";
import { messagesAt, recordingLog } from "../support/fake-ports.ts";

const RELEASE = "a".repeat(40);
const WORKER = "recipes/service-worker.js";
const APP_MANIFEST_LINK =
	'<link rel="manifest" href="/recipes/pwa/manifest.webmanifest">';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
const UNPINNED = { assetPin: undefined };
const OFFLINE_API = "_astro/recipe-offline.fixture.js";
/** What every recipe app build holds besides its pages: its release, app manifest and offline API module. */
const APP_FILES: Readonly<Record<string, string>> = {
	"release.json": JSON.stringify({ sha: RELEASE }),
	"recipes/pwa/manifest.webmanifest": "{}",
	[OFFLINE_API]: "export const saveRecipe = () => {};",
};

/** The digest a manifest must record for a file holding `text`, computed apart from the build. */
const digestOf = (text: string) => ({
	sha256: createHash("sha256").update(text).digest("hex"),
	size: Buffer.byteLength(text),
});

// The manifest shapes the worker downloads, as the recipe app's offline
// contract states them, checked here without the worker's own parser.
const DIGEST = z.strictObject({
	sha256: z.string().regex(/^[0-9a-f]{64}$/u),
	size: z.int().nonnegative(),
});
const ASSETS = z
	.array(z.tuple([z.string().startsWith("/"), DIGEST]))
	.transform((entries) => new Map(entries));
const RECIPE_MANIFEST = z.strictObject({
	schemaVersion: z.literal(1),
	id: z.string(),
	release: z.string(),
	image: z.string().optional(),
	imagePaths: z.array(z.string()),
	assets: ASSETS,
});
const SAVED_VIEW_MANIFEST = z.strictObject({
	schemaVersion: z.literal(1),
	release: z.string(),
	assets: ASSETS,
});

interface MemorySite {
	readonly site: SiteFiles;
	/** Replaces a file's text, or removes the file for `undefined`. */
	set(path: string, text: string | undefined): void;
	text(path: string): string;
	has(path: string): boolean;
}

/**
 * A built site in memory, holding `seed` (path relative to the root → text).
 * A directory exists while some file lies under it, as on disk.
 */
function memorySite(seed: Readonly<Record<string, string>>): MemorySite {
	const files = new Map<string, Uint8Array<ArrayBuffer>>();
	const set = (path: string, text: string | undefined) => {
		if (text === undefined) files.delete(path);
		else files.set(path, new TextEncoder().encode(text));
	};
	for (const [path, text] of Object.entries(seed)) set(path, text);
	return {
		site: {
			list(directory) {
				const under = [...files.keys()].filter((path) =>
					path.startsWith(`${directory}/`),
				);
				return under.length > 0
					? Promise.resolve(under)
					: Promise.reject(new Error(`The site has no directory ${directory}`));
			},
			read: (path) => Promise.resolve(files.get(path)),
			write: (path, contents) => {
				files.set(path, contents);
				return Promise.resolve();
			},
		},
		set,
		text(path) {
			const contents = files.get(path);
			if (contents === undefined) throw new Error(`The site has no ${path}`);
			return new TextDecoder().decode(contents);
		},
		has: (path) => files.has(path),
	};
}

/**
 * A compiler whose worker script is its policy and then the configuration as
 * JSON, so a test can read the configuration a build gave the worker.
 */
const plainCompiler = (policy = "worker policy 1"): WorkerCompiler => ({
	policy: () => Promise.resolve(policy),
	script: (config) => Promise.resolve(`${policy}\n${JSON.stringify(config)}`),
});

/** The ports a build of `built` runs on, with the Web Crypto digest the worker verifies by. */
const portsOf = (
	built: MemorySite,
	compiler: WorkerCompiler = plainCompiler(),
): SnapshotPorts => ({
	site: built.site,
	compiler,
	sha256: subtleSha256(crypto.subtle),
});

const build = (built: MemorySite, compiler?: WorkerCompiler) =>
	buildRecipePwa(portsOf(built, compiler), UNPINNED);

const offlineManifest = (built: MemorySite, id: string) =>
	RECIPE_MANIFEST.parse(
		JSON.parse(built.text(`recipes/data/offline/${id}.json`)),
	);

/**
 * Two recipes that share a stylesheet and each load their own script, beside
 * the save module that lazy-loads the offline API.
 */
function twoRecipeFiles(): Record<string, string> {
	const files: Record<string, string> = {
		...APP_FILES,
		"recipes/index.html": APP_MANIFEST_LINK,
		"_astro/recipe-offline-save.fixture.js": "export {};",
		"shared.css": "body { color: black; }",
		"one.js": 'export const recipe = "one";',
		"two.js": 'export const recipe = "two";',
	};
	for (const id of ["one", "two"]) {
		files[`recipes/${id}/index.html`] =
			`<link rel="stylesheet" href="/shared.css"><script src="/${id}.js"></script>`;
		files[`recipes/data/packs/${id}.json`] = JSON.stringify({
			releaseId: RELEASE,
			recipe: { id },
		});
	}
	return files;
}

const twoRecipeSite = (): MemorySite => memorySite(twoRecipeFiles());

describe("recipe PWA build", () => {
	it("installs what the landing and saved pages load as the app shell, but no recipe page, illustration or worker", async () => {
		const built = memorySite({
			...APP_FILES,
			"recipes/index.html": `<!doctype html><html><head>
<link rel="MANIFEST" href="/recipes/pwa/manifest.webmanifest">
<link rel="ALTERNATE" type="TEXT/MARKDOWN" href="/recipes/index.md">
<link rel="alternate" type="text/html" href="/not-a-resource.html">
<noscript><link rel="STYLESHEET" href="/fallback.css"></noscript>
<script type="module" src="/_astro/entry.js"></script>
<script src="/recipes/service-worker.js"></script>
<link rel="modulepreload" href="/_astro/preload.js">
<link rel="icon" href="/icon.svg"><link rel="apple-touch-icon" href="/touch.svg">
<link rel="stylesheet" href="/ignored-query.css?v=1">
</head><body>
<astro-island component-url="/_astro/component.js" renderer-url="/_astro/renderer.js"></astro-island>
<img src="/thumb.svg" srcset="/small.svg 1x, /big.svg 2x"><source srcset="/wide.svg 2x">
<img src="/recipes/media/hero.svg"><img src="/blog/media/default.webp">
<img src="" href="/missing-fallback.svg"><img src="https://example.invalid/remote.svg">
<template><img src="/missing-template.svg"><astro-island component-url="/missing-template.js"></astro-island></template>
<a href="/not-a-resource/">Navigation</a></body></html>`,
			"recipes/index.md": "# Recipes\n",
			"recipes/test-recipe/index.html": "<h1>Test recipe</h1>",
			"recipes/data/packs/test-recipe.json": "{}",
			"_astro/entry.js":
				'const telemetry = "/_vercel/speed-insights/script.js"; export { telemetry };',
			"_astro/preload.js": "export {};",
			"_astro/component.js": "export {};",
			"_astro/renderer.js": "export {};",
			"fallback.css": "body { color: black; }",
			...Object.fromEntries(
				["icon", "touch", "thumb", "small", "big", "wide"].map((name) => [
					`${name}.svg`,
					SVG,
				]),
			),
		});

		const { cache, shell } = await build(built);

		assert.match(cache, /^recipe-pages-pwa-[0-9a-f]{20}$/u);
		assert.deepEqual(shell, [
			"/_astro/component.js",
			"/_astro/entry.js",
			"/_astro/preload.js",
			"/_astro/recipe-offline.fixture.js",
			"/_astro/renderer.js",
			"/big.svg",
			"/fallback.css",
			"/icon.svg",
			"/recipes/",
			"/recipes/index.md",
			"/recipes/pwa/manifest.webmanifest",
			"/small.svg",
			"/thumb.svg",
			"/touch.svg",
			"/wide.svg",
		]);
		assert.ok(built.has(WORKER));
	});

	it("writes a release-bound offline manifest for each recipe page, with its first illustration and not its siblings", async () => {
		const built = memorySite({
			...APP_FILES,
			"recipes/index.html": APP_MANIFEST_LINK,
			"recipes/all/index.html": "<h1>All keto recipes</h1>",
			"recipes/saved/index.html": "<h1>Saved recipes</h1>",
			"recipes/carrot-cake/index.html":
				"<h1>Carrot cake retirement notice</h1>",
			"recipes/test-recipe/index.html": `<!doctype html><html><body>
<img src="/recipes/media/photo.svg" srcset="/recipes/media/small.svg 1x, /recipes/media/large.svg 2x">
<astro-island component-url="/_astro/component.js" renderer-url="/_astro/renderer.js"></astro-island>
</body></html>`,
			"recipes/data/packs/test-recipe.json": "{}",
			"recipes/media/photo.svg": SVG,
			"_astro/component.js": "export {};",
			"_astro/renderer.js": "export {};",
			"_astro/recipe-summary.abc123.js": 'import("./print.js");',
			"_astro/print.js": "export {};",
		});

		await build(built);

		for (const page of ["all", "saved", "carrot-cake"]) {
			assert.equal(built.has(`recipes/data/offline/${page}.json`), false, page);
		}
		const manifest = offlineManifest(built, "test-recipe");
		assert.equal(manifest.id, "test-recipe");
		assert.equal(manifest.release, RELEASE);
		assert.equal(manifest.image, "/recipes/media/photo.svg");
		assert.deepEqual(manifest.imagePaths, [
			"/recipes/media/photo.svg",
			"/recipes/media/small.svg",
			"/recipes/media/large.svg",
		]);
		assert.deepEqual(
			[...manifest.assets.keys()],
			[
				"/_astro/component.js",
				"/_astro/print.js",
				"/_astro/recipe-offline.fixture.js",
				"/_astro/recipe-summary.abc123.js",
				"/_astro/renderer.js",
				"/recipes/data/packs/test-recipe.json",
				"/recipes/media/photo.svg",
				"/recipes/test-recipe/",
			],
		);
		assert.deepEqual(
			manifest.assets.get("/recipes/media/photo.svg"),
			digestOf(SVG),
		);
		const savedView = SAVED_VIEW_MANIFEST.parse(
			JSON.parse(built.text("recipes/data/offline/_saved-view.json")),
		);
		assert.equal(savedView.release, RELEASE);
		assert.deepEqual(
			[...savedView.assets.keys()],
			["/_astro/print.js", "/_astro/recipe-summary.abc123.js"],
		);
	});

	it("rebuilds an unchanged site to the same worker and manifests, byte for byte", async () => {
		const built = twoRecipeSite();
		const outputs = () =>
			[
				WORKER,
				"recipes/data/offline/one.json",
				"recipes/data/offline/two.json",
			].map((path) => built.text(path));
		const first = await build(built);
		const firstOutputs = outputs();

		assert.deepEqual(await build(built), first);
		assert.deepEqual(outputs(), firstOutputs);
	});

	it("records a changed shared file's new digest in every recipe manifest that holds it, under a new shell cache", async () => {
		const built = twoRecipeSite();
		const first = await build(built);
		const firstWorker = built.text(WORKER);

		const changed = "body { color: rebeccapurple; }";
		built.set("shared.css", changed);
		const second = await build(built);

		for (const id of ["one", "two"]) {
			assert.deepEqual(
				offlineManifest(built, id).assets.get("/shared.css"),
				digestOf(changed),
				id,
			);
		}
		assert.notEqual(
			second.cache,
			first.cache,
			"the shell cache names each recipe manifest by its digest",
		);
		assert.notEqual(built.text(WORKER), firstWorker);
	});

	it("saves each recipe's own script with it, and not its sibling's", async () => {
		const built = twoRecipeSite();
		await build(built);

		for (const [id, other] of [
			["one", "two"],
			["two", "one"],
		] as const) {
			const { assets } = offlineManifest(built, id);
			assert.deepEqual(
				assets.get(`/${id}.js`),
				digestOf(`export const recipe = "${id}";`),
			);
			assert.equal(assets.has(`/${other}.js`), false);
		}
	});

	it("names a new shell cache for a changed worker policy, though no file changed", async () => {
		const built = twoRecipeSite();
		const before = await build(built, plainCompiler("worker policy 1"));
		const after = await build(built, plainCompiler("worker policy 2"));

		assert.deepEqual(after.shell, before.shell);
		assert.notEqual(after.cache, before.cache);
	});

	it("installs ?dpl= pinned assets and their static imports by path, and saves lazy chunks with each recipe", async () => {
		const pin = "dpl_fixture_A";
		const built = memorySite({
			...APP_FILES,
			"recipes/index.html": `${APP_MANIFEST_LINK}<link rel="stylesheet" href="/_astro/styles.css?dpl=${pin}"><script type="module" src="/_astro/entry.js?dpl=${pin}"></script><link rel="stylesheet" href="/_astro/missing.css?v=1">`,
			"recipes/test-recipe/index.html": `<astro-island component-url="/_astro/entry.js?dpl=${pin}" renderer-url="/_astro/shared.js?dpl=${pin}"></astro-island>`,
			"recipes/data/packs/test-recipe.json": "{}",
			"_astro/entry.js": `import './shared.js?dpl=${pin}'; export const later = () => import(\`./lazy.js?dpl=${pin}\`);`,
			"_astro/shared.js": "export const value = 1;",
			"_astro/lazy.js": "export const later = 2;",
			"_astro/styles.css": `:root{--tw-content:""}@font-face{font-family:Fixture;src:url(/_astro/font.abc.woff2?dpl=${pin})format("woff2"),url(/_astro/font.abc.woff?dpl=${pin})format("woff")}`,
			"_astro/font.abc.woff2": "fixture-font-bytes",
		});
		const pinned = () => buildRecipePwa(portsOf(built), { assetPin: pin });

		const { shell } = await pinned();

		assert.deepEqual(
			shell.filter((path) => path.startsWith("/_astro/")),
			[
				"/_astro/entry.js",
				"/_astro/font.abc.woff2",
				"/_astro/recipe-offline.fixture.js",
				"/_astro/shared.js",
				"/_astro/styles.css",
			],
		);
		const { assets } = offlineManifest(built, "test-recipe");
		assert.deepEqual(
			assets.get("/_astro/lazy.js"),
			digestOf("export const later = 2;"),
		);
		assert.ok([...assets.keys()].every((path) => !path.includes("?")));

		built.set("_astro/shared.js", "export const value = 3;");
		await pinned();
		assert.deepEqual(
			offlineManifest(built, "test-recipe").assets.get("/_astro/shared.js"),
			digestOf("export const value = 3;"),
		);
	});

	it.each([
		{
			build: "a build pinned to another deployment",
			assetPin: "dpl_fixture_A",
		},
		{ build: "an unpinned build", assetPin: undefined },
	])("refuses a pinned asset in $build", async ({ assetPin }) => {
		const built = memorySite({
			...APP_FILES,
			"recipes/index.html": `${APP_MANIFEST_LINK}<script src="/_astro/entry.js?dpl=other"></script>`,
			"_astro/entry.js": "export {};",
		});
		await assert.rejects(buildRecipePwa(portsOf(built), { assetPin }), {
			message:
				"pwa-build: generated asset has an unexpected deployment pin: /_astro/entry.js?dpl=other",
		});
		assert.equal(built.has(WORKER), false);
	});

	it("names the page and the file when a page names a file the build does not contain", async () => {
		const built = twoRecipeSite();
		built.set("shared.css", undefined);
		await assert.rejects(build(built), {
			message:
				"pwa-build: /recipes/one/ names /shared.css, which the build does not contain",
		});
	});

	it("names the script that imports a missing file, not the page that loads the script", async () => {
		const built = twoRecipeSite();
		built.set("recipes/one/index.html", '<script src="/one.js"></script>');
		built.set("one.js", 'import "/two-helper.js";');
		await assert.rejects(build(built), {
			message:
				"pwa-build: /one.js names /two-helper.js, which the build does not contain",
		});
	});

	it.each([
		"/../outside.css",
		"../../outside.css",
		"/recipes/%2E%2E/outside.css",
	])(
		"refuses a page that names %s, which climbs by a '..' segment, naming the page",
		async (href) => {
			const built = twoRecipeSite();
			built.set(
				"recipes/one/index.html",
				`<link rel="stylesheet" href="${href}"><script src="/one.js"></script>`,
			);
			await assert.rejects(build(built), {
				message: `pwa-build: /recipes/one/ names ${href}, which climbs by a ".." segment`,
			});
			assert.equal(built.has(WORKER), false);
		},
	);

	it("refuses a path that would not name its file byte for byte, naming who needs it", async () => {
		const escaped = twoRecipeSite();
		escaped.set(
			"recipes/one/index.html",
			'<link rel="stylesheet" href="/shared%20copy.css">',
		);
		escaped.set("shared copy.css", "body { color: black; }");
		await assert.rejects(build(escaped), {
			message:
				'pwa-build: /recipes/one/ names "/shared%20copy.css", which is not a plain path inside the site',
		});

		const spaced = twoRecipeSite();
		spaced.set("recipes/odd page/index.html", "<h1>Odd page</h1>");
		await assert.rejects(build(spaced), {
			message:
				'pwa-build: the recipe app needs "/recipes/odd page/", which is not a plain path inside the site',
		});
		assert.equal(spaced.has(WORKER), false);
	});

	it("refuses a landing page that links no recipe app manifest", async () => {
		const unlinked = twoRecipeSite();
		unlinked.set("recipes/index.html", "<h1>Recipes</h1>");
		await assert.rejects(build(unlinked), {
			message:
				"pwa-build: /recipes/ links no /recipes/pwa/manifest.webmanifest; RecipeLayout should add it.",
		});
	});

	it("refuses a build without the offline API module, whose shell could not save a recipe", async () => {
		const built = twoRecipeSite();
		built.set(OFFLINE_API, undefined);
		await assert.rejects(build(built), {
			message:
				"pwa-build: /_astro/ holds no recipe offline API module (recipe-offline.*.js), which the app shell needs to save recipes",
		});
		assert.equal(built.has(WORKER), false);
	});

	it("refuses a release.json that names no full release", async () => {
		const built = twoRecipeSite();
		built.set("release.json", JSON.stringify({ sha: "main" }));
		await assert.rejects(build(built), {
			message: 'pwa-build: release.json names no full release SHA: "main"',
		});
	});

	it("refuses a release.json that is not JSON, saying which file", async () => {
		const built = twoRecipeSite();
		built.set("release.json", `{"sha": "${RELEASE}"`);
		await assert.rejects(build(built), {
			message: /^pwa-build: release\.json is not valid JSON: \S/u,
		});
		assert.equal(built.has(WORKER), false);
	});

	it("refuses a build without a release.json", async () => {
		const built = twoRecipeSite();
		built.set("release.json", undefined);
		await assert.rejects(build(built), {
			message:
				"pwa-build: the recipe app needs /release.json, which the build does not contain",
		});
	});
});

describe("node --import ./build/ts-sources.ts build/recipes/pwa-build.ts", () => {
	const directories: string[] = [];
	afterEach(async () => {
		await Promise.all(
			directories
				.splice(0)
				.map((directory) => rm(directory, { recursive: true, force: true })),
		);
	});

	/** `twoRecipeFiles` written to a fresh directory on disk. */
	async function siteOnDisk(): Promise<string> {
		const root = await mkdtemp(join(tmpdir(), "recipe-pwa-build-"));
		directories.push(root);
		await Promise.all(
			Object.entries(twoRecipeFiles()).map(async ([path, text]) => {
				await mkdir(dirname(join(root, path)), { recursive: true });
				await writeFile(join(root, path), text);
			}),
		);
		return root;
	}

	const workerExists = (root: string) =>
		stat(join(root, WORKER)).then(
			() => true,
			() => false,
		);

	it("writes the worker and offline manifests into the built site on disk and reports the shell", async () => {
		const root = await siteOnDisk();
		const { log, lines } = recordingLog();

		await main([], { ports: nodeSnapshotPorts(root), env: {}, log });

		const [line, ...more] = messagesAt(lines, "info");
		assert.deepEqual(more, []);
		const { cache } =
			/^Wrote \/recipes\/service-worker\.js: (?<cache>recipe-pages-pwa-[0-9a-f]{20}), 3 files\.$/u.exec(
				line ?? "",
			)?.groups ?? {};
		assert.ok(cache !== undefined, `unexpected report: ${line}`);
		assert.ok(
			(await readFile(join(root, WORKER), "utf8")).includes(`"${cache}"`),
			"the worker carries the cache it reported",
		);
		const one = RECIPE_MANIFEST.parse(
			JSON.parse(
				await readFile(join(root, "recipes/data/offline/one.json"), "utf8"),
			),
		);
		assert.equal(one.release, RELEASE);
		assert.deepEqual(
			one.assets.get("/shared.css"),
			digestOf("body { color: black; }"),
		);
	});

	it("rebuilds an unchanged site on disk to the same esbuild worker and manifests, byte for byte", async () => {
		const root = await siteOnDisk();
		const outputs = () =>
			Promise.all(
				[
					WORKER,
					"recipes/data/offline/one.json",
					"recipes/data/offline/two.json",
					"recipes/data/offline/_saved-view.json",
				].map((path) => readFile(join(root, path))),
			);
		const rebuild = async () => {
			const { log, lines } = recordingLog();
			await main([], { ports: nodeSnapshotPorts(root), env: {}, log });
			return { reports: messagesAt(lines, "info"), files: await outputs() };
		};

		const first = await rebuild();
		const second = await rebuild();

		assert.deepEqual(second.reports, first.reports);
		assert.deepEqual(second.files, first.files);
	});

	it("reports a file missing on disk as missing from the build", async () => {
		const root = await siteOnDisk();
		await rm(join(root, "one.js"));
		await assert.rejects(
			main([], {
				ports: nodeSnapshotPorts(root),
				env: {},
				log: recordingLog().log,
			}),
			{
				message:
					"pwa-build: /recipes/one/ names /one.js, which the build does not contain",
			},
		);
	});

	it("refuses a built site without an /_astro/ directory rather than building without its modules", async () => {
		const root = await siteOnDisk();
		await rm(join(root, "_astro"), { recursive: true });
		await assert.rejects(
			main([], {
				ports: nodeSnapshotPorts(root),
				env: {},
				log: recordingLog().log,
			}),
			{ code: "ENOENT" },
		);
		assert.equal(await workerExists(root), false);
	});

	it("writes no worker for a maintenance build, and says so", async () => {
		const root = await siteOnDisk();
		const { log, lines } = recordingLog();

		await main([], {
			ports: nodeSnapshotPorts(root),
			env: { MAINTENANCE_MODE: "true" },
			log,
		});

		assert.deepEqual(messagesAt(lines, "info"), [
			"Maintenance build: no recipe service worker written.",
		]);
		assert.equal(await workerExists(root), false);
	});

	it("pins to the Vercel deployment it builds, as Astro does", async () => {
		const root = await siteOnDisk();
		await writeFile(
			join(root, "recipes/index.html"),
			`${APP_MANIFEST_LINK}<script src="/_astro/entry.js?dpl=dpl_built"></script>`,
		);
		await writeFile(join(root, "_astro/entry.js"), "");
		const vercel = (deployment: string) => ({
			VERCEL: "1",
			VERCEL_SKEW_PROTECTION_ENABLED: "1",
			VERCEL_DEPLOYMENT_ID: deployment,
		});
		const run = (env: Record<string, string>) =>
			main([], {
				ports: nodeSnapshotPorts(root),
				env,
				log: recordingLog().log,
			});

		await run(vercel("dpl_built"));
		await assert.rejects(run(vercel("dpl_other")), {
			message: /unexpected deployment pin/u,
		});
	});

	it("refuses arguments with its usage, before building or reporting anything", async () => {
		const root = await siteOnDisk();
		const { log, lines } = recordingLog();

		await assert.rejects(
			main(["dist"], { ports: nodeSnapshotPorts(root), env: {}, log }),
			{
				message:
					/^usage: node --import \.\/build\/ts-sources\.ts build\/recipes\/pwa-build\.ts/u,
			},
		);

		assert.deepEqual(lines, []);
		assert.equal(await workerExists(root), false);
	});

	it("refuses a misspelled maintenance switch, before building or reporting anything", async () => {
		const root = await siteOnDisk();
		const { log, lines } = recordingLog();

		await assert.rejects(
			main([], {
				ports: nodeSnapshotPorts(root),
				env: { MAINTENANCE_MODE: "yes" },
				log,
			}),
			{ message: /MAINTENANCE_MODE/u },
		);

		assert.deepEqual(lines, []);
		assert.equal(await workerExists(root), false);
	});
});
