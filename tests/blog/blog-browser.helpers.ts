// Black-box browser helpers for the blog suite: opening the blog listing and
// search pages, waiting on their load-more and result states, and reading
// their cards.
import type { Browser, BrowserContext, Page } from "playwright";
import {
	collectErrors,
	stubOffOrigin,
	waitForHydration,
} from "../browser.helpers.ts";
import { DESKTOP } from "../suite.helpers.ts";
import type { VercelSite } from "../vercel-site.helpers.ts";

const RESULT_COUNT = /^\d+ results?$/u;

export async function openBrowsePage(
	browser: Browser,
	site: VercelSite,
	{
		viewport = DESKTOP,
		javaScriptEnabled = true,
	}: {
		viewport?: { width: number; height: number };
		javaScriptEnabled?: boolean;
	} = {},
) {
	const context = await browser.newContext({ viewport, javaScriptEnabled });
	await stubOffOrigin(context, site.origin);
	const page = await context.newPage();
	const errors: string[] = collectErrors(page);
	page.setDefaultTimeout(5000);
	return { context, page, errors };
}

export async function navigate(site: VercelSite, page: Page, path = "/blog/") {
	await page.goto(`${site.origin}${path}`, { waitUntil: "domcontentloaded" });
	await waitForHydration(page);
}

export async function countIs(page: Page, count: number) {
	await page.waitForFunction(
		(expected) => document.querySelectorAll(".post-card").length === expected,
		count,
	);
}

// Let the real observer deliver the previous scroll before issuing another
// input. A rendered batch alone does not mean its async observer callback ended.
export async function loadMoreVisibility(page: Page, intersecting: boolean) {
	const observerHandle = await page
		.locator(".load-more")
		.evaluateHandle((node, expected) => {
			const state: {
				complete: boolean;
				observer: IntersectionObserver | null;
			} = { complete: false, observer: null };
			const observer = new IntersectionObserver((entries) => {
				if (entries.some((entry) => entry.isIntersecting === expected)) {
					state.complete = true;
					observer.disconnect();
				}
			});
			state.observer = observer;
			observer.observe(node);
			return state;
		}, intersecting);
	try {
		await page.waitForFunction((value) => value.complete, observerHandle);
	} finally {
		await observerHandle.evaluate((value) => value.observer?.disconnect());
		await observerHandle.dispose();
	}
}

export async function appendByScrolling(page: Page, count: number) {
	await page.locator(".load-more").scrollIntoViewIfNeeded();
	await loadMoreVisibility(page, false);
	await countIs(page, count);
}

/** Waits until keyboard focus is on the card link at `card`. */
export async function focusedOn(page: Page, card: number) {
	await page.waitForFunction(
		(index) =>
			document.activeElement ===
			document.querySelectorAll(".post-card-link")[index],
		card,
	);
}

export function cardHrefs(page: Page): Promise<(string | null)[]> {
	return page
		.locator(".post-card-link")
		.evaluateAll((links) => links.map((link) => link.getAttribute("href")));
}

export function loadMore(page: Page) {
	return page.getByRole("link", { name: "Load more posts", exact: true });
}

export function categoryLinks(document: Document): (string | null)[] {
	return [...document.querySelectorAll(".post-card .post-meta a")].map((link) =>
		link.getAttribute("href"),
	);
}

export async function openSearch(
	site: VercelSite,
	context: BrowserContext,
	search = "",
) {
	await stubOffOrigin(context, site.origin);
	const page = await context.newPage();
	page.setDefaultTimeout(5000);
	// Page and console errors stay apart: the failed-index tests expect a logged
	// console error while page errors stay empty.
	const errors: string[] = [];
	const consoleErrors: string[] = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	page.on("console", (message) => {
		if (message.type() === "error") consoleErrors.push(message.text());
	});
	await navigate(site, page, `/blog/search/${search}`);
	return { page, errors, consoleErrors };
}

export function searchHeading(page: Page) {
	return page.getByRole("heading", { level: 1 }).textContent();
}

export function countLine(count: number) {
	return `${count} ${count === 1 ? "result" : "results"}`;
}

export async function searchResults(page: Page) {
	const status = page.getByRole("status");
	await status.getByText(RESULT_COUNT).waitFor();
	const hrefs = (await cardHrefs(page)).filter(
		(href): href is string => href !== null,
	);
	return {
		count: (await status.textContent())?.trim() ?? "",
		hrefs,
		firstTitle:
			hrefs.length > 0
				? await page.locator(".post-card-link").first().textContent()
				: null,
		cardsInStatus: await status.locator(".post-card").count(),
	};
}

export function listing(
	publishedHrefs: ReadonlySet<string>,
	found: Awaited<ReturnType<typeof searchResults>>,
) {
	return {
		countMatchesCards: found.count === countLine(found.hrefs.length),
		severalPosts: found.hrefs.length > 1,
		unpublished: found.hrefs.filter((href) => !publishedHrefs.has(href)),
		cardsInStatus: found.cardsInStatus,
	};
}
