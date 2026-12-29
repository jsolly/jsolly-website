import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { SITE_ORIGIN } from "../../src/content/constants.ts";
import { collectErrors, stubOffOrigin } from "../helpers/browser.ts";
import { DIST } from "../helpers/built-site.ts";
import { DESKTOP } from "../helpers/fixtures.ts";

const ISLAND_MODULE = /\s(?:component|renderer)-url="(?<url>[^"]+)"/gu;

declare global {
	interface Window {
		__ssrIslandNodes?: Element[];
		__stableNodes?: Element[];
	}
}

/** A request as the page's HTML names it: its path and any `?dpl=` pin. */
const asNamed = ({ pathname, search }: URL) => `${pathname}${search}`;

/** Every island module `path`'s HTML names, as written there. */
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
			(url) => held.has(asNamed(url)),
			async (route) => {
				intercepted.add(asNamed(new URL(route.request().url())));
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

// Pages report errors only from SITE_ORIGIN; every other origin sends nothing.
const CLIENT_ERROR_PATH = "/api/client-error/";
const REPORT_DEADLINE_MS = 10_000;

interface ProductionPage {
	readonly page: Page;
	/** The next error report the page posts, as its JSON body; start it before the error. */
	readonly nextReport: () => Promise<unknown>;
	/** Every error report posted so far, as its JSON body. */
	readonly reports: readonly unknown[];
	readonly close: () => Promise<void>;
}

/**
 * Opens `path` as a visitor of the production site would: the browser is on
 * https://www.jsolly.com, and each request there is answered by the local
 * deployment at `origin`. The error endpoint writes to CloudWatch, so it is
 * the one stand-in: it records the report the page posts and answers 204, as
 * the receiver does. `userAgent` names another browser than the suite's.
 */
export async function openAsProduction(
	browser: Browser,
	origin: string,
	path: string,
	{ userAgent }: { userAgent?: string } = {},
): Promise<ProductionPage> {
	const reports: unknown[] = [];
	const context = await browser.newContext({
		serviceWorkers: "block",
		...(userAgent !== undefined && { userAgent }),
	});
	try {
		await stubOffOrigin(context, SITE_ORIGIN);
		await context.route(
			(url) => url.origin === SITE_ORIGIN,
			async (route) => {
				const request = route.request();
				const url = new URL(request.url());
				if (url.pathname === CLIENT_ERROR_PATH) {
					reports.push(request.postDataJSON());
					return route.fulfill({ status: 204 });
				}
				const response = await route.fetch({
					url: `${origin}${url.pathname}${url.search}`,
					maxRedirects: 0,
				});
				return route.fulfill({ response });
			},
		);
		const page = await context.newPage();
		await page.goto(`${SITE_ORIGIN}${path}`);
		const nextReport = async () =>
			(
				await page.waitForRequest(
					(request) => new URL(request.url()).pathname === CLIENT_ERROR_PATH,
					{ timeout: REPORT_DEADLINE_MS },
				)
			).postDataJSON();
		return { page, nextReport, reports, close: () => context.close() };
	} catch (error) {
		await context.close();
		throw error;
	}
}

/** The message an uncaught-error scenario throws, which the report must name. */
export const UNCAUGHT_MESSAGE = "recipe island missed a required node";

/**
 * Raises a page error the reporter hears, as a broken script would. The
 * filename carries a query so the scenario can require the report to drop it.
 */
export function raiseUncaught(page: Page): Promise<unknown> {
	return page.evaluate((message) => {
		const error = new Error(message);
		window.dispatchEvent(
			new ErrorEvent("error", {
				message,
				filename: `${location.href}?visitor=1`,
				lineno: 12,
				colno: 3,
				error,
			}),
		);
	}, UNCAUGHT_MESSAGE);
}

interface Answer {
	readonly status: number;
	readonly contentType: string;
	readonly vary: string;
	readonly body: string;
}

/** Whether a `Vary` header names `Accept` itself (not `Accept-Encoding`). */
export const variesOnAccept = (vary: string): boolean =>
	vary.split(",").some((token) => token.trim().toLowerCase() === "accept");

/** What `path` on `origin` answers an HTTP request that accepts `accept`. */
async function answer(
	origin: string,
	path: string,
	accept: string,
): Promise<Answer> {
	const response = await fetch(`${origin}${path}`, {
		headers: { Accept: accept },
		redirect: "manual",
	});
	return {
		status: response.status,
		contentType: response.headers.get("content-type") ?? "",
		vary: response.headers.get("vary") ?? "",
		body: await response.text(),
	};
}

/** What `path` on `origin` answers an agent that asks for Markdown. */
export function markdownAnswer(origin: string, path: string): Promise<Answer> {
	return answer(origin, path, "text/markdown");
}

/** What `path` on `origin` answers a request for its HTML page. */
export function htmlAnswer(origin: string, path: string): Promise<Answer> {
	return answer(origin, path, "text/html");
}

/** The Markdown file the build wrote for the blog post `slug`. */
export function builtPostMarkdown(slug: string): Promise<string> {
	return readFile(join(DIST, "blog", `${slug}.md`), "utf8");
}

interface MissingPage {
	readonly page: Page;
	/** The HTTP status the document came back with. */
	readonly status: number | undefined;
	/** Uncaught script errors on the page; a 404 document's own console line is expected. */
	readonly scriptErrors: readonly string[];
	readonly close: () => Promise<void>;
}

/** Opens the missing `path` on `origin` as a desktop visitor following a broken link. */
export async function openMissingPage(
	browser: Browser,
	origin: string,
	path: string,
): Promise<MissingPage> {
	const context = await browser.newContext({ viewport: DESKTOP });
	try {
		await stubOffOrigin(context, origin);
		const page = await context.newPage();
		const scriptErrors: string[] = [];
		page.on("pageerror", (error) => scriptErrors.push(String(error)));
		const response = await page.goto(`${origin}${path}`);
		return {
			page,
			status: response?.status(),
			scriptErrors,
			close: () => context.close(),
		};
	} catch (error) {
		await context.close();
		throw error;
	}
}
