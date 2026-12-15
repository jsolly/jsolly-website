import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { PRODUCTION_ORIGIN } from "../../monitoring/production-sanity-scenario.ts";
import { collectErrors, stubOffOrigin } from "../helpers/browser.ts";
import { DIST } from "../helpers/built-site.ts";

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

// Pages report errors only from PRODUCTION_ORIGIN; every other origin sends nothing.
const CLIENT_ERROR_PATH = "/api/client-error/";
const REPORT_DEADLINE_MS = 10_000;

interface ProductionPage {
	readonly page: Page;
	/** The next error report the page posts, as its JSON body; start it before the error. */
	readonly nextReport: () => Promise<unknown>;
	readonly close: () => Promise<void>;
}

/**
 * Opens `path` as a visitor of the production site would: the browser is on
 * https://www.jsolly.com, and each request there is answered by the local
 * deployment at `origin`. The error endpoint writes to CloudWatch, so it is
 * the one stand-in: it records the report the page posts and answers 204, as
 * the receiver does.
 */
export async function openAsProduction(
	browser: Browser,
	origin: string,
	path: string,
): Promise<ProductionPage> {
	const context = await browser.newContext({ serviceWorkers: "block" });
	await stubOffOrigin(context, PRODUCTION_ORIGIN);
	await context.route(
		(url) => url.origin === PRODUCTION_ORIGIN,
		async (route) => {
			const request = route.request();
			const url = new URL(request.url());
			if (url.pathname === CLIENT_ERROR_PATH)
				return route.fulfill({ status: 204 });
			const response = await route.fetch({
				url: `${origin}${url.pathname}${url.search}`,
				maxRedirects: 0,
			});
			return route.fulfill({ response });
		},
	);
	const page = await context.newPage();
	await page.goto(`${PRODUCTION_ORIGIN}${path}`);
	const nextReport = async () =>
		(
			await page.waitForRequest(
				(request) => new URL(request.url()).pathname === CLIENT_ERROR_PATH,
				{ timeout: REPORT_DEADLINE_MS },
			)
		).postDataJSON();
	return { page, nextReport, close: () => context.close() };
}

interface Answer {
	readonly status: number;
	readonly contentType: string;
	readonly vary: string;
	readonly body: string;
}

async function answer(url: string, accept: string): Promise<Answer> {
	const response = await fetch(url, { headers: { Accept: accept } });
	return {
		status: response.status,
		contentType: response.headers.get("content-type") ?? "",
		vary: response.headers.get("vary") ?? "",
		body: await response.text(),
	};
}

/** What `path` on `origin` answers an agent that asks for Markdown. */
export function markdownAnswer(origin: string, path: string): Promise<Answer> {
	return answer(`${origin}${path}`, "text/markdown");
}

/** What `path` on `origin` answers a browser's navigation. */
export function htmlAnswer(origin: string, path: string): Promise<Answer> {
	return answer(
		`${origin}${path}`,
		"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
	);
}
