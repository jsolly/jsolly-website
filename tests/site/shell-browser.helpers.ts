import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { z } from "zod";
import { collectErrors, stubOffOrigin } from "../browser.helpers.ts";
import { DIST } from "../built-site.helpers.ts";

const ISLAND_MODULE = /\s(?:component|renderer)-url="(?<url>[^"]+)"/gu;

declare global {
	interface Window {
		__ssrIslandNodes?: Element[];
		__stableNodes?: Element[];
	}
}

async function islandModules(path: string): Promise<Set<string>> {
	const html = await readFile(join(DIST, path, "index.html"), "utf8");
	return new Set(
		[...html.matchAll(ISLAND_MODULE)]
			.map((match) => {
				const { url } = match.groups ?? {};
				return url;
			})
			.filter((url): url is string => url !== undefined),
	);
}

/**
 * Opens `path` on `origin` with every island module held back until the
 * server-rendered island nodes are collected, then releases them and reports
 * how many of those nodes survive hydration, overall and among those matching
 * `stable`, with the page errors and the island modules held and intercepted.
 */
export async function nodeReuse(
	browser: Browser,
	origin: string,
	path: string,
	stable = ":not(*)",
) {
	const held = await islandModules(path);
	const intercepted = new Set<string>();
	let release: (() => void) | undefined;
	const released = new Promise<void>((resolveRelease) => {
		release = resolveRelease;
	});
	const context = await browser.newContext({ serviceWorkers: "block" });
	try {
		await stubOffOrigin(context, origin);
		await context.route(
			(url) => held.has(url.pathname),
			async (route) => {
				intercepted.add(new URL(route.request().url()).pathname);
				await released;
				await route.continue();
			},
		);
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
		await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
		const { total, stableTotal } = await page.evaluate((selector) => {
			window.__ssrIslandNodes = [
				...document.querySelectorAll("astro-island[ssr] *"),
			];
			window.__stableNodes = [
				...document.querySelectorAll(`astro-island[ssr] :is(${selector})`),
			];
			return {
				total: window.__ssrIslandNodes.length,
				stableTotal: window.__stableNodes.length,
			};
		}, stable);
		release?.();
		// Recipe summaries continue loading after hydration. Observe the actual
		// hydration/preferences boundary rather than global network quiescence.
		await page.waitForFunction(
			() =>
				!document.querySelector("astro-island[ssr]") &&
				!document.querySelector('[data-preferences-ready="false"]'),
		);
		const { reused, stableReused } = await page.evaluate(() => ({
			reused: (window.__ssrIslandNodes ?? []).filter((node) => node.isConnected)
				.length,
			stableReused: (window.__stableNodes ?? []).filter(
				(node) => node.isConnected,
			).length,
		}));
		return {
			total,
			reused,
			stable: { reused: stableReused, total: stableTotal },
			errors,
			held,
			intercepted,
		};
	} finally {
		release?.();
		await context.close();
	}
}

/** The text, href, target and rel of each link in the page's navigation landmark labelled `name`. */
export function landmarkLinks(page: Page, name: string) {
	return page.locator(`nav[aria-label="${name}"] a`).evaluateAll((links) =>
		links.map((link) => ({
			text: link.textContent.trim(),
			href: link.getAttribute("href"),
			target: link.getAttribute("target"),
			rel: link.getAttribute("rel"),
		})),
	);
}

/** Whether `a` and `b` hold exactly the same items. */
export function sameSet(a: Set<string>, b: Set<string>): boolean {
	return a.size === b.size && [...a].every((item) => b.has(item));
}

/**
 * The built home page of `dist` with the release sha its `release.json`
 * records replaced by `sha`: the page a deployment of the next release serves.
 */
export async function nextReleaseIndexHtml(
	dist: string,
	sha: string,
): Promise<string> {
	const originalSha = z
		.object({ sha: z.string() })
		.parse(JSON.parse(await readFile(`${dist}/release.json`, "utf8"))).sha;
	return (await readFile(`${dist}/index.html`, "utf8")).replaceAll(
		originalSha,
		sha,
	);
}
