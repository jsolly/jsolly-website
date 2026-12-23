import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { collectErrors, stubOffOrigin } from "../helpers/browser.ts";
import { builtRelease, DIST } from "../helpers/built-site.ts";

/** The release that reaches visitors while they have the site open. */
export const NEXT_SHA = "b".repeat(40);

/** The home page the next release serves: the built one, naming NEXT_SHA. */
async function nextReleaseIndexHtml(): Promise<string> {
	const html = await readFile(join(DIST, "index.html"), "utf8");
	return html.replaceAll(await builtRelease(), NEXT_SHA);
}

interface OpenHomePage {
	readonly context: BrowserContext;
	readonly page: Page;
	/** The page's console errors and uncaught errors so far. */
	readonly errors: string[];
	/** Deploys the next release: `/` and `/release.json` answer with it from now on. */
	readonly deployNext: () => void;
}

/**
 * Opens the home page of `origin` in a fresh context with a fake clock, after
 * its first release check, with the next release ready to deploy. The caller
 * closes the context.
 */
export async function openHomeBeforeRelease(
	browser: Browser,
	origin: string,
): Promise<OpenHomePage> {
	const nextIndexHtml = await nextReleaseIndexHtml();
	let deployed = false;
	const context = await browser.newContext({ serviceWorkers: "block" });
	try {
		await stubOffOrigin(context, origin);
		await context.route(`${origin}/release.json`, (route) => {
			if (!deployed) return route.continue();
			return route.fulfill({
				status: 200,
				contentType: "application/json",
				headers: { "Cache-Control": "no-store" },
				body: JSON.stringify({ sha: NEXT_SHA }),
			});
		});
		await context.route(`${origin}/`, (route) => {
			if (!deployed) return route.continue();
			return route.fulfill({
				status: 200,
				contentType: "text/html; charset=utf-8",
				headers: { "Cache-Control": "no-store" },
				body: nextIndexHtml,
			});
		});
		const page = await context.newPage();
		const errors = collectErrors(page);
		await page.clock.install();
		await Promise.all([
			page.waitForResponse((response) =>
				response.url().endsWith("/release.json"),
			),
			page.goto(`${origin}/`),
		]);
		return {
			context,
			page,
			errors,
			deployNext: () => {
				deployed = true;
			},
		};
	} catch (error) {
		await context.close();
		throw error;
	}
}

/** Moves the page's clock past the next release check and waits for that check. */
export async function nextReleaseCheck(page: Page): Promise<void> {
	const check = page.waitForResponse((response) =>
		response.url().endsWith("/release.json"),
	);
	await page.clock.fastForward(6 * 60_000);
	await check;
}
