import {
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll as after, beforeAll as before } from "vitest";
import { buildRecipePwa } from "../../build/recipes/pwa-build.mjs";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { serveStatic } from "./pages.mjs";

// The recipe app offline: it installs and the cooking tools work offline, an
// update waits until every recipe tab closes, and a failed download keeps the
// previous snapshot or claims no readiness, while a maintenance deploy (no
// worker) leaves the installed app as it was. A and B differ in a marker on
// /recipes/ and in tiny static test markers; "broken" is B with a precached
// icon missing, and "maintenance" is A without its worker.
const DIST = resolve("dist");
const LANDING = "/recipes/";
const SCOPE = "/recipes/";
const WORKER = "/recipes/service-worker.js";
const DATA_FILES = [
	"/recipes/data/pwa-test-marker.json",
	"/recipes/data/pwa-test-marker.md",
];
const RELEASE_ATTRIBUTE = /data-release="[a-f0-9]{40}"/u;
const SNAPSHOT_META = 'meta[name="pwa-test-snapshot"]';
// biome-ignore lint/security/noSecrets: a CSS selector, not credential material.
const MANIFEST_LINK = 'link[rel="manifest"]';
const RECIPES = new URL(
	"../../src/components/recipes/recipes.json",
	import.meta.url,
);
const { recipes } = JSON.parse(await readFile(RECIPES, "utf8"));
const RECIPE_PAGES = [
	LANDING,
	"/recipes/meals/",
	"/recipes/smoothies/",
	"/recipes/saved/",
	...recipes.map(({ id }) => `/recipes/${id}/`),
];
const SERVINGS = /^Servings/u;
const SHARED_RECIPE =
	"/recipes/shawarma-chicken-bowls/?servings=8&starch=shawarma-chicken-bowls:pita_one";
const LEARN_MORE = "Learn more about Tabular Recipe Notation";
const INSTRUCTIONS =
	"Save recipes to your home screen. On iPhone or iPad, open in Safari and choose Share → Add to Home Screen. Other browsers offer Install or Add to Home Screen in their menu.";
const SAVED = "Opened recipes can be saved for offline use.";
const OFFLINE = "You are offline.";

let fixture;
/** @type {{ origin: string; close: () => Promise<void> }} */
let site;
/** @type {import("playwright").Browser} */
let browser;
/** @type {Record<"A" | "B" | "broken" | "maintenance", { cache: string; directory: string; urls: string[] }>} */
const snapshots = {};
let served;

// Creates a lightweight overlay directory mirroring `source` via symlinks,
// omitting one relative file path (e.g. `recipes/service-worker.js`) so
// variant deployments copy zero bytes.
async function symlinkWithout(source, target, omittedSegments) {
	await mkdir(target, { recursive: true });
	const [skip, ...rest] = omittedSegments;
	for (const entry of await readdir(source)) {
		if (entry === skip) {
			if (rest.length > 0) {
				// biome-ignore lint/performance/noAwaitInLoops: shallow path descent along a single omitted file.
				await symlinkWithout(join(source, entry), join(target, entry), rest);
			}
			continue;
		}
		await symlink(join(source, entry), join(target, entry));
	}
}

async function snapshot(label) {
	const directory = join(fixture, label);
	await mkdir(directory, { recursive: true });
	// Symlink read-only top-level directories (blog, notebooks, _astro, etc.);
	// copy only mutable release.json and recipes/ (symlinking 65 MB recipes/media).
	for (const entry of await readdir(DIST)) {
		if (entry === "release.json" || entry === "recipes") continue;
		// biome-ignore lint/performance/noAwaitInLoops: small fixed list of top-level entries.
		await symlink(join(DIST, entry), join(directory, entry));
	}
	await mkdir(join(directory, "recipes"), { recursive: true });
	for (const entry of await readdir(join(DIST, "recipes"))) {
		if (entry === "media") {
			// biome-ignore lint/performance/noAwaitInLoops: single read-only media symlink.
			await symlink(
				join(DIST, "recipes/media"),
				join(directory, "recipes/media"),
			);
			continue;
		}
		await cp(join(DIST, "recipes", entry), join(directory, "recipes", entry), {
			recursive: true,
		});
	}
	const release = label.toLowerCase().repeat(40);
	const builtRelease = JSON.parse(
		await readFile(join(DIST, "release.json"), "utf8"),
	).sha;
	const summaryRoot = join(directory, "recipes/data/summaries");
	const summary = JSON.parse(
		await readFile(join(summaryRoot, `library-${builtRelease}.json`), "utf8"),
	);
	await writeFile(
		join(summaryRoot, `library-${release}.json`),
		JSON.stringify({ ...summary, release }),
	);
	const searchRoot = join(directory, "recipes/data/search");
	const search = JSON.parse(
		await readFile(join(searchRoot, `index-${builtRelease}.json`), "utf8"),
	);
	await writeFile(
		join(searchRoot, `index-${release}.json`),
		JSON.stringify({ ...search, release }),
	);
	await writeFile(
		join(directory, "release.json"),
		JSON.stringify({ sha: release }),
	);
	await Promise.all(
		RECIPE_PAGES.map(async (route) => {
			const file = join(directory, route, "index.html");
			await writeFile(
				file,
				(await readFile(file, "utf8"))
					.replaceAll(builtRelease, release)
					.replace(RELEASE_ATTRIBUTE, `data-release="${release}"`),
			);
		}),
	);
	await Promise.all(
		recipes.map(async ({ id }) => {
			const file = join(directory, `recipes/data/packs/${id}.json`);
			const pack = JSON.parse(await readFile(file, "utf8"));
			await writeFile(file, JSON.stringify({ ...pack, releaseId: release }));
		}),
	);
	const landing = join(directory, LANDING, "index.html");
	await writeFile(
		landing,
		(await readFile(landing, "utf8")).replace(
			"</head>",
			`<meta name="pwa-test-snapshot" content="${label}">${DATA_FILES.map((path) => `<link rel="alternate" type="text/markdown" href="${path}">`).join("")}</head>`,
		),
	);
	await writeFile(
		join(directory, DATA_FILES[0]),
		JSON.stringify({ testSnapshot: label }),
	);
	await writeFile(join(directory, DATA_FILES[1]), `# Snapshot ${label}\n`);
	const built = await buildRecipePwa(directory);
	return { directory, ...built };
}

function setupRecipePwaFixture() {
	before(async () => {
		fixture = await mkdtemp(join(tmpdir(), "recipe-pwa-test-"));
		snapshots.A = await snapshot("A");
		snapshots.B = await snapshot("B");
		const broken = join(fixture, "broken");
		await symlinkWithout(snapshots.B.directory, broken, [
			"recipes",
			"pwa",
			"icon-512.png",
		]);
		snapshots.broken = { ...snapshots.B, directory: broken };
		const maintenance = join(fixture, "maintenance");
		await symlinkWithout(snapshots.A.directory, maintenance, [
			"recipes",
			"service-worker.js",
		]);
		snapshots.maintenance = { ...snapshots.A, directory: maintenance };
		served = join(fixture, "served");
		await serve("A");
		site = await serveStatic(served, {
			Vary: "Accept",
			"Cache-Control": "no-store",
		});
		browser = await launchLoopbackBrowser();
	});

	after(async () => {
		await browser?.close();
		await site?.close();
		if (fixture) await rm(fixture, { recursive: true, force: true });
	});
}

async function serve(label) {
	const next = `${served}.next`;
	await symlink(snapshots[label].directory, next, "dir");
	await rename(next, served);
}

const statusText = (page, text) =>
	page.getByText(text, { exact: false }).waitFor({ state: "attached" });
const snapshotLabel = (page) =>
	page.locator(SNAPSHOT_META).getAttribute("content");
const dataLabel = (page) =>
	page.evaluate(
		async (path) => (await (await fetch(path)).json()).testSnapshot,
		DATA_FILES[0],
	);
const statuses = (page, paths) =>
	page.evaluate(
		(urls) => Promise.all(urls.map(async (url) => (await fetch(url)).status)),
		paths,
	);
const controlled = (page) =>
	page.evaluate(() => navigator.serviceWorker.controller !== null);
const noUpdateWaiting = (page) =>
	page.evaluate(
		async () =>
			(await navigator.serviceWorker.getRegistration()).waiting === null,
	);

async function navigateHydrated(page, url) {
	if (url) await page.goto(url);
	else await page.reload();
	await page.waitForFunction(
		() => !document.querySelector("astro-island[ssr]"),
	);
}

export {
	browser,
	controlled,
	DATA_FILES,
	dataLabel,
	INSTRUCTIONS,
	LANDING,
	LEARN_MORE,
	MANIFEST_LINK,
	navigateHydrated,
	noUpdateWaiting,
	OFFLINE,
	RECIPE_PAGES,
	SAVED,
	SCOPE,
	SERVINGS,
	SHARED_RECIPE,
	serve,
	setupRecipePwaFixture,
	site,
	snapshotLabel,
	snapshots,
	statuses,
	statusText,
	WORKER,
};
