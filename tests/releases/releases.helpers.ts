import { readFile } from "node:fs/promises";
import type { Browser, BrowserContext, Page } from "playwright";
import { releaseFile } from "../../monitoring/production-sanity-scenario.ts";
import { collectErrors, stubOffOrigin } from "../helpers/browser.ts";

/**
 * The built home page of `dist` with the release sha its `release.json`
 * records replaced by `sha`: the page a deployment of the next release serves.
 */
export async function nextReleaseIndexHtml(
	dist: string,
	sha: string,
): Promise<string> {
	const originalSha = releaseFile.parse(
		JSON.parse(await readFile(`${dist}/release.json`, "utf8")),
	).sha;
	return (await readFile(`${dist}/index.html`, "utf8")).replaceAll(
		originalSha,
		sha,
	);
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
 * its first release check, with the next release (`nextSha`, whose home page
 * is `nextIndexHtml`) ready to deploy. The caller closes the context.
 */
export async function openHomeBeforeRelease(
	browser: Browser,
	origin: string,
	nextSha: string,
	nextIndexHtml: string,
): Promise<OpenHomePage> {
	let deployed = false;
	const context = await browser.newContext({ serviceWorkers: "block" });
	await stubOffOrigin(context, origin);
	await context.route(`${origin}/release.json`, (route) => {
		if (!deployed) return route.continue();
		return route.fulfill({
			status: 200,
			contentType: "application/json",
			headers: { "Cache-Control": "no-store" },
			body: JSON.stringify({ sha: nextSha }),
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
	const initialCheck = page.waitForResponse((response) =>
		response.url().endsWith("/release.json"),
	);
	await page.goto(`${origin}/`);
	await initialCheck;
	return {
		context,
		page,
		errors,
		deployNext: () => {
			deployed = true;
		},
	};
}

/** Moves the page's clock past the next release check and waits for that check. */
export async function nextReleaseCheck(page: Page): Promise<void> {
	const check = page.waitForResponse((response) =>
		response.url().endsWith("/release.json"),
	);
	await page.clock.fastForward(6 * 60_000);
	await check;
}
