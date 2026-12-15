import {
	copyFile,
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
import { dirname, join } from "node:path";
import { globby } from "globby";
import type {
	Browser,
	BrowserContext,
	BrowserContextOptions,
	Page,
} from "playwright";
import { vi } from "vitest";
import {
	buildRecipePwa,
	type RecipePwa,
} from "../../build/recipes/pwa-build.ts";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { fieldsOf } from "../../src/lib/guards.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";
import { waitForHydration } from "../helpers/browser.ts";
import { DIST } from "../helpers/built-site.ts";
import { serveSite, type VercelSite } from "../helpers/deployment.ts";
import { it as suiteIt } from "../helpers/fixtures.ts";

// The deployments the recipe app's offline browser suite switches between,
// served from one origin with a browser that can reach nothing else.
//
// A and B are copies of the built recipe app as if built at releases
// "aaaa…" and "bbbb…", each with its own worker. Two marker files that the
// landing page links, so the shell installs them, carry each copy's release,
// letting a page tell which deployment served a subresource. "broken" serves
// B without one icon the shell installs, so its download fails; "maintenance"
// serves A without its worker, as a maintenance build deploys.

/** `text` as a release id; throws when it is not a full lowercase SHA. */
function releaseId(text: string): ReleaseId {
	if (!isReleaseId(text)) throw new Error(`${text} is not a release id`);
	return text;
}

type Deployment = "A" | "B" | "broken" | "maintenance";

/** A copy of the built recipe app at its own release, with the worker the build wrote for it. */
interface BuiltRelease extends RecipePwa {
	readonly release: ReleaseId;
	readonly directory: string;
}

export interface RecipePwaFixture {
	readonly browser: Browser;
	readonly origin: string;
	/** Every request the origin answered so far, in arrival order. */
	readonly requests: VercelSite["requests"];
	readonly releases: { readonly A: BuiltRelease; readonly B: BuiltRelease };
	/** Switches what the origin serves to `deployment`, atomically. */
	deploy(deployment: Deployment): Promise<void>;
	close(): Promise<void>;
}

/** The marker files each release's landing page links, by site path. */
export const MARKERS = {
	json: "/recipes/data/pwa-test-marker.json",
	markdown: "/recipes/data/pwa-test-marker.md",
} as const;

const RECIPES = "recipes";
/** What a copy rewrites: the recipe pages, their Markdown and their data. */
const RELEASED_TEXT = /\.(?:html|md|json)$/u;

async function builtRelease(dist: string): Promise<ReleaseId> {
	const value: unknown = JSON.parse(
		await readFile(join(dist, "release.json"), "utf8"),
	);
	const { sha } = fieldsOf(value);
	if (!isReleaseId(sha))
		throw new Error(
			`${dist}/release.json names no release: ${JSON.stringify(sha)}`,
		);
	return sha;
}

/**
 * Copies the recipe app in `dist` to `directory` as if built at `release`:
 * every recipe file that names the built release, in its name or its text,
 * names `release` instead. Everything outside /recipes/, and the
 * illustrations, stays a link into `dist`, which nothing here writes through.
 */
async function copyAtRelease(
	dist: string,
	directory: string,
	release: ReleaseId,
): Promise<BuiltRelease> {
	const built = await builtRelease(dist);
	await mkdir(join(directory, RECIPES), { recursive: true });
	await Promise.all([
		...(await readdir(dist))
			.filter((entry) => entry !== RECIPES && entry !== "release.json")
			.map((entry) => symlink(join(dist, entry), join(directory, entry))),
		symlink(join(dist, RECIPES, "media"), join(directory, RECIPES, "media")),
		writeFile(
			join(directory, "release.json"),
			JSON.stringify({ sha: release }),
		),
	]);
	const files = await globby("**/*", {
		cwd: join(dist, RECIPES),
		ignore: ["media/**"],
	});
	await Promise.all(
		files.map(async (file) => {
			const source = join(dist, RECIPES, file);
			const target = join(directory, RECIPES, file.replaceAll(built, release));
			await mkdir(dirname(target), { recursive: true });
			if (!RELEASED_TEXT.test(file)) return copyFile(source, target);
			const text = await readFile(source, "utf8");
			return writeFile(target, text.replaceAll(built, release));
		}),
	);

	const landing = join(directory, RECIPES, "index.html");
	const html = await readFile(landing, "utf8");
	if (!html.includes(`data-release="${release}"`) || !html.includes("</head>"))
		throw new Error(
			`${dist}/recipes/index.html has no head naming the built release ${built}`,
		);
	const links = Object.values(MARKERS)
		.map((path) => `<link rel="alternate" type="text/markdown" href="${path}">`)
		.join("");
	await Promise.all([
		writeFile(landing, html.replace("</head>", `${links}</head>`)),
		writeFile(join(directory, MARKERS.json), JSON.stringify({ release })),
		writeFile(join(directory, MARKERS.markdown), `# Release ${release}\n`),
	]);
	const pwa = await buildRecipePwa(directory, { assetPin: undefined });
	return { ...pwa, release, directory };
}

/**
 * `source` at `target` without the file at relative path `omitted`: links to
 * each entry beside it, so the variant copies no bytes.
 */
async function linkedWithout(
	source: string,
	target: string,
	omitted: string,
): Promise<void> {
	const [entry, ...rest] = omitted.split("/");
	await mkdir(target, { recursive: true });
	await Promise.all(
		(await readdir(source)).map((name) => {
			if (name !== entry)
				return symlink(join(source, name), join(target, name));
			return rest.length === 0
				? Promise.resolve()
				: linkedWithout(join(source, name), join(target, name), rest.join("/"));
		}),
	);
}

/**
 * Builds every deployment from the built dist/, serves A, and launches the
 * browser. A setup that fails part-way removes what it made.
 */
async function openRecipePwaFixture(): Promise<RecipePwaFixture> {
	const dist = DIST;
	const root = await mkdtemp(join(tmpdir(), "recipe-pwa-test-"));
	const closers: (() => Promise<void>)[] = [
		() => rm(root, { recursive: true, force: true }),
	];
	const close = async () => {
		const failures: unknown[] = [];
		for (const closer of closers.splice(0).reverse()) {
			try {
				// biome-ignore lint/performance/noAwaitInLoops: each resource closes before the one it depends on.
				await closer();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length > 0)
			throw new AggregateError(failures, "Recipe PWA fixture did not close");
	};
	try {
		const [A, B] = await Promise.all([
			copyAtRelease(dist, join(root, "A"), releaseId("a".repeat(40))),
			copyAtRelease(dist, join(root, "B"), releaseId("b".repeat(40))),
		]);
		const directories: Readonly<Record<Deployment, string>> = {
			A: A.directory,
			B: B.directory,
			broken: join(root, "broken"),
			maintenance: join(root, "maintenance"),
		};
		await Promise.all([
			linkedWithout(
				B.directory,
				directories.broken,
				"recipes/pwa/icon-512.png",
			),
			linkedWithout(
				A.directory,
				directories.maintenance,
				"recipes/service-worker.js",
			),
		]);
		const served = join(root, "served");
		const deploy = async (deployment: Deployment) => {
			const next = `${served}.next`;
			await symlink(directories[deployment], next, "dir");
			await rename(next, served);
		};
		await deploy("A");
		const site = await serveSite(served);
		closers.push(site.close);
		const browser = await launchLoopbackBrowser();
		closers.push(() => browser.close());
		return {
			browser,
			origin: site.origin,
			requests: site.requests,
			releases: { A, B },
			deploy,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

/** The recipe app's two releases on one loopback origin, shared by a test file. */
export const it = suiteIt.extend(
	"pwa",
	{ scope: "file" },
	// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; the app has none.
	async ({}, { onCleanup }): Promise<RecipePwaFixture> => {
		const pwa = await openRecipePwaFixture();
		onCleanup(() => pwa.close());
		return pwa;
	},
);

// The recipe app's pages as a reader's browser meets them in a deployment of
// the deployments above: opening and reloading them, installing the
// worker, saving recipes offline, finding updates, and reading which release
// served a page and which a subresource.

export const LANDING = "/recipes/";
export const WORKER = "/recipes/service-worker.js";
const SAVED = "Opened recipes can be saved for offline use.";

/** The address of `path` on the deployment's origin. */
export const pwaUrl = (pwa: RecipePwaFixture, path: string) =>
	`${pwa.origin}${path}`;

/** Loads `path`, or reloads the page without one, and waits for its islands to hydrate. */
export async function navigate(
	pwa: RecipePwaFixture,
	page: Page,
	path?: string,
): Promise<void> {
	if (path === undefined) await page.reload();
	else await page.goto(pwaUrl(pwa, path));
	await waitForHydration(page);
}

export const statusText = (page: Page, text: string) =>
	page.getByText(text, { exact: false }).waitFor({ state: "attached" });

/** The release the page's document was built at. */
export const servedRelease = (page: Page) =>
	page.locator("#site-update-notice").getAttribute("data-release");

/** The release named by the marker a fetch from the page receives. */
export async function markerRelease(page: Page): Promise<unknown> {
	const marker = await page.evaluate(
		async (path): Promise<unknown> => (await fetch(path)).json(),
		MARKERS.json,
	);
	const { release } = fieldsOf(marker);
	return release;
}

export const statuses = (page: Page, paths: readonly string[]) =>
	page.evaluate(
		(urls) => Promise.all(urls.map(async (path) => (await fetch(path)).status)),
		paths,
	);

export const controlled = (page: Page) =>
	page.evaluate(() => navigator.serviceWorker.controller !== null);

/** Opens the landing page and waits until the installed worker controls it. */
export async function installApp(
	pwa: RecipePwaFixture,
	page: Page,
): Promise<void> {
	await navigate(pwa, page, LANDING);
	await statusText(page, SAVED);
	await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

/** Opens recipe `id` and waits until its status confirms the offline save. */
export async function saveOffline(
	pwa: RecipePwaFixture,
	page: Page,
	id: string,
): Promise<void> {
	await navigate(pwa, page, `/recipes/${id}/`);
	await page
		.getByRole("status")
		.filter({ hasText: "Available offline" })
		.waitFor({ state: "visible", timeout: 30_000 });
}

/**
 * Opens a page inside the app's scope in another tab, which makes the browser
 * check the deployed worker script for an update, and waits until the origin
 * has answered that check.
 */
export async function checkForUpdate(
	pwa: RecipePwaFixture,
	context: BrowserContext,
): Promise<void> {
	const seen = pwa.requests.length;
	const probe = await context.newPage();
	try {
		await navigate(pwa, probe, LANDING);
		await vi.waitFor(
			() => {
				if (
					!pwa.requests
						.slice(seen)
						.some(({ url: served }) => served === pwaUrl(pwa, WORKER))
				)
					throw new Error("The browser has not checked the worker script yet");
			},
			{ timeout: 30_000, interval: 100 },
		);
	} finally {
		await probe.close();
	}
}

/**
 * Opens the app in a new tab and closes it again; resolves the releases that
 * tab saw: its document's, then its marker's.
 */
export async function reopenedReleases(
	pwa: RecipePwaFixture,
	context: BrowserContext,
): Promise<readonly [unknown, unknown]> {
	const tab = await context.newPage();
	try {
		await navigate(pwa, tab, LANDING);
		return [await servedRelease(tab), await markerRelease(tab)];
	} finally {
		await tab.close();
	}
}

/** Runs `scenario` in a fresh browser context, which it then closes. */
export async function inContext(
	pwa: RecipePwaFixture,
	options: BrowserContextOptions,
	scenario: (context: BrowserContext) => Promise<void>,
): Promise<void> {
	const context = await pwa.browser.newContext(options);
	try {
		await scenario(context);
	} finally {
		await context.close();
	}
}
