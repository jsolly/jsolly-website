import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import {
	buildRecipePwa,
	main,
	type SiteFiles,
	siteDirectory,
} from "../../build/recipes/pwa-build.ts";
import {
	parseRecipeManifest,
	parseSavedViewManifest,
	type RecipeManifest,
} from "../../build/recipes/worker/config.ts";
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
	const files = new Map<string, Uint8Array>();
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
 * Recipe `id`'s offline manifest, read with the worker's own parser so a
 * manifest the worker would refuse fails here too. Expected values come from
 * each test's seed.
 */
const offlineManifest = (site: MemorySite, id: string): RecipeManifest =>
	parseRecipeManifest(JSON.parse(site.text(`recipes/data/offline/${id}.json`)));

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

		const { cache, shell } = await buildRecipePwa(built.site, UNPINNED);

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

		await buildRecipePwa(built.site, UNPINNED);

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
		const savedView = parseSavedViewManifest(
			JSON.parse(built.text("recipes/data/offline/_saved-view.json")),
		);
		assert.equal(savedView.release, RELEASE);
		assert.deepEqual(
			[...savedView.assets.keys()],
			["/_astro/print.js", "/_astro/recipe-summary.abc123.js"],
		);
	});

	it("rebuilds identical bytes, and a changed shared file changes the shell cache and every manifest that holds it", async () => {
		const built = twoRecipeSite();
		const first = await buildRecipePwa(built.site, UNPINNED);
		const firstWorker = built.text(WORKER);
		const sharedDigest = (id: string) =>
			offlineManifest(built, id).assets.get("/shared.css");
		const originalDigest = sharedDigest("one");

		assert.deepEqual(await buildRecipePwa(built.site, UNPINNED), first);
		assert.equal(built.text(WORKER), firstWorker);

		built.set("shared.css", "body { color: rebeccapurple; }");
		const second = await buildRecipePwa(built.site, UNPINNED);
		assert.notEqual(
			second.cache,
			first.cache,
			"the shell cache names each recipe manifest by its digest",
		);
		for (const [id, other] of [
			["one", "two"],
			["two", "one"],
		] as const) {
			const { assets } = offlineManifest(built, id);
			assert.notDeepEqual(assets.get("/shared.css"), originalDigest);
			assert.ok(assets.has(`/${id}.js`));
			assert.equal(assets.has(`/${other}.js`), false);
		}
		assert.deepEqual(sharedDigest("one"), sharedDigest("two"));

		assert.notEqual(built.text(WORKER), firstWorker);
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

		const { shell } = await buildRecipePwa(built.site, { assetPin: pin });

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
		const pinned = offlineManifest(built, "test-recipe");
		assert.ok(pinned.assets.has("/_astro/lazy.js"));
		assert.ok([...pinned.assets.keys()].every((path) => !path.includes("?")));

		built.set("_astro/shared.js", "export const value = 3;");
		await buildRecipePwa(built.site, { assetPin: pin });
		assert.notDeepEqual(
			offlineManifest(built, "test-recipe").assets.get("/_astro/shared.js"),
			pinned.assets.get("/_astro/shared.js"),
		);
	});

	it("refuses an asset pinned to another deployment, or any pin in an unpinned build", async () => {
		const built = memorySite({
			...APP_FILES,
			"recipes/index.html": `${APP_MANIFEST_LINK}<script src="/_astro/entry.js?dpl=other"></script>`,
			"_astro/entry.js": "export {};",
		});
		for (const assetPin of ["dpl_fixture_A", undefined]) {
			// biome-ignore lint/performance/noAwaitInLoops: one build at a time over the same site.
			await assert.rejects(buildRecipePwa(built.site, { assetPin }), {
				message:
					"pwa-build: generated asset has an unexpected deployment pin: /_astro/entry.js?dpl=other",
			});
		}
	});

	it("names the page and the file when a page names a file the build does not contain", async () => {
		const built = twoRecipeSite();
		built.set("shared.css", undefined);
		await assert.rejects(buildRecipePwa(built.site, UNPINNED), {
			message:
				"pwa-build: /recipes/one/ names /shared.css, which the build does not contain",
		});
	});

	it("refuses a landing page that links no recipe app manifest", async () => {
		const unlinked = twoRecipeSite();
		unlinked.set("recipes/index.html", "<h1>Recipes</h1>");
		await assert.rejects(buildRecipePwa(unlinked.site, UNPINNED), {
			message:
				"pwa-build: /recipes/ links no /recipes/pwa/manifest.webmanifest; RecipeLayout should add it.",
		});
	});

	it("refuses a build without the offline API module, whose shell could not save a recipe", async () => {
		const built = twoRecipeSite();
		built.set(OFFLINE_API, undefined);
		await assert.rejects(buildRecipePwa(built.site, UNPINNED), {
			message:
				"pwa-build: /_astro/ holds no recipe offline API module (recipe-offline.*.js), which the app shell needs to save recipes",
		});
		assert.equal(built.has(WORKER), false);
	});

	it("refuses a release.json that names no full release, or a build without one", async () => {
		const unreleased = twoRecipeSite();
		unreleased.set("release.json", JSON.stringify({ sha: "main" }));
		await assert.rejects(buildRecipePwa(unreleased.site, UNPINNED), {
			message: 'pwa-build: release.json names no full release SHA: "main"',
		});
		unreleased.set("release.json", undefined);
		await assert.rejects(buildRecipePwa(unreleased.site, UNPINNED), {
			message:
				"pwa-build: the recipe app needs /release.json, which the build does not contain",
		});
	});
});

describe("node build/recipes/pwa-build.ts", () => {
	const directories: string[] = [];
	afterEach(async () => {
		await Promise.all(
			directories
				.splice(0)
				.map((directory) => rm(directory, { recursive: true, force: true })),
		);
	});

	/** `twoRecipeSite` written to a fresh directory on disk. */
	async function siteOnDisk(): Promise<string> {
		const root = await mkdtemp(join(tmpdir(), "recipe-pwa-build-"));
		directories.push(root);
		const site = siteDirectory(root);
		await Promise.all(
			Object.entries(twoRecipeFiles()).map(([path, text]) =>
				site.write(path, new TextEncoder().encode(text)),
			),
		);
		return root;
	}

	it("writes the worker and offline manifests into the built site on disk and reports the shell", async () => {
		const root = await siteOnDisk();
		const { log, lines } = recordingLog();

		assert.equal(
			await main([], { site: siteDirectory(root), env: {}, log }),
			0,
		);

		const [line, ...more] = messagesAt(lines, "info");
		assert.deepEqual(more, []);
		assert.ok(line);
		assert.match(
			line,
			/^Wrote \/recipes\/service-worker\.js: recipe-pages-pwa-[0-9a-f]{20}, 3 files\.$/u,
		);
		assert.ok((await stat(join(root, WORKER))).size > 0);
		assert.equal(
			parseRecipeManifest(
				JSON.parse(
					await readFile(join(root, "recipes/data/offline/one.json"), "utf8"),
				),
			).release,
			RELEASE,
		);
	});

	it("reports a file missing on disk as missing from the build", async () => {
		const root = await siteOnDisk();
		await rm(join(root, "one.js"));
		await assert.rejects(
			main([], { site: siteDirectory(root), env: {}, log: recordingLog().log }),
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
			main([], { site: siteDirectory(root), env: {}, log: recordingLog().log }),
			{ code: "ENOENT" },
		);
		await assert.rejects(stat(join(root, WORKER)), { code: "ENOENT" });
	});

	it("writes no worker for a maintenance build", async () => {
		const root = await siteOnDisk();
		const { log, lines } = recordingLog();

		assert.equal(
			await main([], {
				site: siteDirectory(root),
				env: { MAINTENANCE_MODE: "true" },
				log,
			}),
			0,
		);

		assert.deepEqual(messagesAt(lines, "info"), [
			"Maintenance build: no recipe service worker written.",
		]);
		await assert.rejects(stat(join(root, WORKER)), { code: "ENOENT" });
	});

	it("pins to the Vercel deployment it builds, as Astro does", async () => {
		const root = await siteOnDisk();
		await writeFile(
			join(root, "recipes/index.html"),
			`${APP_MANIFEST_LINK}<script src="/_astro/entry.js?dpl=dpl_built"></script>`,
		);
		await siteDirectory(root).write("_astro/entry.js", new Uint8Array());
		const vercel = (deployment: string) => ({
			VERCEL: "1",
			VERCEL_SKEW_PROTECTION_ENABLED: "1",
			VERCEL_DEPLOYMENT_ID: deployment,
		});
		const run = (env: Record<string, string>) =>
			main([], { site: siteDirectory(root), env, log: recordingLog().log });

		assert.equal(await run(vercel("dpl_built")), 0);
		await assert.rejects(run(vercel("dpl_other")), {
			message: /unexpected deployment pin/u,
		});
	});

	it("refuses arguments and a misspelled maintenance switch before building", async () => {
		const root = await siteOnDisk();
		const site = siteDirectory(root);
		const { log } = recordingLog();

		await assert.rejects(main(["dist"], { site, env: {}, log }), {
			message: /^usage: node build\/recipes\/pwa-build\.ts/u,
		});
		await assert.rejects(
			main([], { site, env: { MAINTENANCE_MODE: "yes" }, log }),
			{ message: /MAINTENANCE_MODE/u },
		);
		await assert.rejects(stat(join(root, WORKER)), { code: "ENOENT" });
	});
});
