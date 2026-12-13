import assert from "node:assert/strict";
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { postHref } from "../../src/lib/blog/urls.ts";
import {
	collectErrors,
	DIST,
	publishedPosts,
	readBuilt,
	robotsMeta,
	serveStatic,
	stubOffOrigin,
	waitForHydration,
} from "./pages.mjs";

const SITE = "https://www.jsolly.com";
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
// Tall enough that the load-more area stays in reach after every batch.
const TALL = { width: 1280, height: 6000 };
const INDEX = "/blog/search-index.json";
const RESULT_COUNT = /^\d+ results?$/u;
const DJANGO = /django/iu;
const HTMX = /htmx/iu;
const NO_MATCH = "No articles matched. Try a shorter phrase or another topic.";
const HINT =
	"Search titles and article text. Partial words and small typos work too.";
const POST_SLUG = "how-to-get-a-perfect-mozilla-observatory-score";
// The post's h1 id, a legacy fragment (legacy/blogthedata/fragment-ids.json).
const TITLE_ID =
	"how-i-improved-my-security-score-with-mozilla-observatory-a-guide";
const COPIED = "Heading link copied.";

interface ServedSite {
	origin: string;
	close: () => Promise<void>;
}

interface PublishedPost {
	slug: string;
	category: string;
}

declare global {
	interface Window {
		deliverBlogIntersection?: (() => void) | undefined;
		__sameDocument?: boolean;
		indexDeadline?: AbortController;
		__prints?: number;
		__statusTexts?: string[];
	}
}

let site: ServedSite;
let browser: Browser;
let published: PublishedPost[];
let publishedHrefs: Set<string>;

beforeAll(async () => {
	site = await serveStatic(DIST);
	browser = await launchLoopbackBrowser();
	published = await publishedPosts();
	publishedHrefs = new Set(published.map((post) => postHref(post.slug)));
});

afterAll(async () => {
	await browser.close();
	await site.close();
});

async function openBrowsePage({
	observer = true,
	viewport = DESKTOP,
	javaScriptEnabled = true,
}: {
	observer?: boolean | "controlled";
	viewport?: { width: number; height: number };
	javaScriptEnabled?: boolean;
} = {}) {
	const context = await browser.newContext({ viewport, javaScriptEnabled });
	if (observer === "controlled") {
		await context.addInitScript(() => {
			class ControlledIntersectionObserver implements IntersectionObserver {
				readonly root = null;
				readonly rootMargin = "";
				readonly scrollMargin = "";
				readonly thresholds: readonly number[] = [];
				private callback: IntersectionObserverCallback | undefined;
				private readonly observed = new Set<Element>();
				private readonly records: IntersectionObserverEntry[] = [];

				constructor(callback: IntersectionObserverCallback) {
					this.callback = callback;
				}
				observe(target: Element): void {
					this.observed.add(target);
					if (target.matches(".load-more")) {
						window.deliverBlogIntersection = () => {
							const rect = target.getBoundingClientRect();
							const entry: IntersectionObserverEntry = {
								boundingClientRect: rect,
								intersectionRatio: 1,
								intersectionRect: rect,
								isIntersecting: true,
								rootBounds: null,
								target,
								time: performance.now(),
							};
							this.callback?.([entry], this);
						};
					}
				}
				unobserve(target: Element): void {
					this.observed.delete(target);
				}
				takeRecords(): IntersectionObserverEntry[] {
					return this.records.splice(0);
				}
				disconnect(): void {
					this.observed.clear();
					this.callback = undefined;
					window.deliverBlogIntersection = undefined;
				}
			}
			window.IntersectionObserver = ControlledIntersectionObserver;
		});
	} else if (!observer) {
		await context.addInitScript(() => {
			Reflect.deleteProperty(window, "IntersectionObserver");
		});
	}
	await stubOffOrigin(context, site.origin);
	const page = await context.newPage();
	const errors: string[] = collectErrors(page);
	page.setDefaultTimeout(5000);
	return { context, page, errors };
}

async function navigate(page: Page, path = "/blog/") {
	await page.goto(`${site.origin}${path}`, { waitUntil: "domcontentloaded" });
	await waitForHydration(page);
}

async function countIs(page: Page, count: number) {
	await page.waitForFunction(
		(expected) => document.querySelectorAll(".post-card").length === expected,
		count,
	);
}

// Let the real observer deliver the previous scroll before issuing another
// input. A rendered batch alone does not mean its async observer callback ended.
async function loadMoreVisibility(page: Page, intersecting: boolean) {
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

async function appendByScrolling(page: Page, count: number) {
	await page.locator(".load-more").scrollIntoViewIfNeeded();
	await loadMoreVisibility(page, false);
	await countIs(page, count);
}

async function deliverIntersection(page: Page) {
	await page.evaluate(async () => {
		if (!window.deliverBlogIntersection) {
			throw new Error("Blog observer is not observing Load more");
		}
		window.deliverBlogIntersection();
		await new Promise((resolve) => requestAnimationFrame(resolve));
	});
}

function cardHrefs(page: Page): Promise<(string | null)[]> {
	return page
		.locator(".post-card-link")
		.evaluateAll((links) => links.map((link) => link.getAttribute("href")));
}

function loadMore(page: Page) {
	return page.getByRole("link", { name: "Load more posts", exact: true });
}

function categoryLinks(document: Document): (string | null)[] {
	return [...document.querySelectorAll(".post-card .post-meta a")].map((link) =>
		link.getAttribute("href"),
	);
}

async function openSearch(context: BrowserContext, search = "") {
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
	await page.goto(`${site.origin}/blog/search/${search}`, {
		waitUntil: "domcontentloaded",
	});
	await waitForHydration(page);
	return { page, errors, consoleErrors };
}

function searchHeading(page: Page) {
	return page.getByRole("heading", { level: 1 }).textContent();
}

function countLine(count: number) {
	return `${count} ${count === 1 ? "result" : "results"}`;
}

async function searchResults(page: Page) {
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

const LISTED: {
	countMatchesCards: boolean;
	severalPosts: boolean;
	unpublished: string[];
	cardsInStatus: number;
} = {
	countMatchesCards: true,
	severalPosts: true,
	unpublished: [],
	cardsInStatus: 0,
};

function listing(found: Awaited<ReturnType<typeof searchResults>>) {
	return {
		countMatchesCards: found.count === countLine(found.hrefs.length),
		severalPosts: found.hrefs.length > 1,
		unpublished: found.hrefs.filter((href) => !publishedHrefs.has(href)),
		cardsInStatus: found.cardsInStatus,
	};
}

it("scrolling pauses after the automatic budget, keyboard loading resumes, and returning preserves loaded articles", {
	timeout: 30_000,
}, async () => {
	const { context, page, errors } = await openBrowsePage();
	try {
		await navigate(page);
		await countIs(page, 3);
		const expected = await cardHrefs(page);
		await appendByScrolling(page, 6);
		await appendByScrolling(page, 9);
		await appendByScrolling(page, 12);
		assert.equal(await loadMore(page).isVisible(), true);
		assert.equal(
			await page.getByRole("status").textContent(),
			`Showing 12 of ${published.length} articles`,
		);
		await loadMore(page).focus();
		await loadMoreVisibility(page, true);
		await page.keyboard.press("Enter");
		await loadMoreVisibility(page, false);
		await countIs(page, 15);
		await page.waitForFunction(
			() =>
				document.activeElement ===
				document.querySelectorAll(".post-card-link")[12],
		);
		await appendByScrolling(page, 18);
		await appendByScrolling(page, 21);
		await appendByScrolling(page, 24);
		const links = await cardHrefs(page);
		assert.equal(new Set(links).size, 24);
		assert.deepEqual(links.slice(0, 3), expected);
		assert.equal(
			new URL(page.url()).searchParams.get("page"),
			"8",
			"the URL records the 8 loaded batches before leaving",
		);
		const target = page.locator(".post-card-link").nth(5);
		const href = await target.getAttribute("href");
		assert.ok(href, "sixth card has an href");
		await target.click();
		await page.waitForURL(`${site.origin}${href}`);
		await page.goBack({ waitUntil: "domcontentloaded" });
		await countIs(page, 24);
		await navigate(page, "/blog/?page=3");
		await countIs(page, 9);
		await navigate(page, "/blog/?page=999");
		const total = published.length;
		await countIs(page, total);
		assert.equal(await loadMore(page).count(), 0);
		assert.equal(
			await page.getByRole("status").textContent(),
			`Showing ${total} of ${total} articles`,
		);
		assert.ok(
			(await page.locator(".load-more").textContent())?.includes(
				"You've reached the end",
			),
		);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("manual loading remains usable without IntersectionObserver", async () => {
	const { context, page, errors } = await openBrowsePage({ observer: false });
	try {
		await navigate(page);
		await countIs(page, 3);
		await page.evaluate(() => {
			window.__sameDocument = true;
		});
		await loadMore(page).click();
		await countIs(page, 6);
		assert.equal(new URL(page.url()).searchParams.get("page"), "2");
		assert.equal(await page.evaluate(() => window.__sameDocument), true);
		await page.waitForFunction(
			() =>
				document.activeElement ===
				document.querySelectorAll(".post-card-link")[3],
		);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("a keyboard user who reaches Load more on a phone gets no automatic batch until pressing it", async () => {
	const { context, page, errors } = await openBrowsePage({
		viewport: PHONE,
		observer: "controlled",
	});
	try {
		await navigate(page);
		await countIs(page, 3);
		await loadMore(page).focus();
		await deliverIntersection(page);
		assert.equal(await page.locator(".post-card").count(), 3);
		assert.equal(new URL(page.url()).searchParams.get("page"), null);
		await page.keyboard.press("Enter");
		await countIs(page, 6);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("intersecting callbacks stop at the automatic budget and manual loading renews it", async () => {
	const { context, page, errors } = await openBrowsePage({
		viewport: TALL,
		observer: "controlled",
	});
	try {
		await navigate(page);
		await deliverIntersection(page);
		await countIs(page, 12);
		await deliverIntersection(page);
		assert.equal(await page.locator(".post-card").count(), 12);
		assert.equal(new URL(page.url()).searchParams.get("page"), "4");
		assert.equal(await loadMore(page).isVisible(), true);
		assert.equal(
			await page.getByRole("status").textContent(),
			`Showing 12 of ${published.length} articles`,
		);
		await loadMore(page).press("Enter");
		await countIs(page, 15);
		await page.waitForFunction(
			() =>
				document.activeElement ===
				document.querySelectorAll(".post-card-link")[12],
		);
		await deliverIntersection(page);
		await deliverIntersection(page);
		await deliverIntersection(page);
		await countIs(page, 24);
		await deliverIntersection(page);
		assert.equal(await page.locator(".post-card").count(), 24);
		assert.equal(new URL(page.url()).searchParams.get("page"), "8");
		assert.equal(await loadMore(page).isVisible(), true);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("a ?page= value that is not a positive whole number shows the first three cards", async () => {
	const { context, page, errors } = await openBrowsePage();
	const firstBatchAt = async (value: string) => {
		await navigate(page, `/blog/?page=${value}`);
		assert.equal(await page.locator(".post-card").count(), 3, value);
	};
	try {
		await firstBatchAt("0");
		await firstBatchAt("-2");
		await firstBatchAt("abc");
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("without JavaScript the blog home offers the full archive instead of Load more, and the archive lists every published post", async () => {
	const { context, page } = await openBrowsePage({ javaScriptEnabled: false });
	try {
		await page.goto(`${site.origin}/blog/`);
		assert.equal(await page.locator(".post-card").count(), 3);
		assert.equal(
			await page.locator(".load-more").isVisible(),
			false,
			"no-script.css hides Load more, which needs JavaScript",
		);
		const archive = page.getByRole("link", {
			name: "Browse every article without JavaScript",
		});
		assert.equal(await archive.isVisible(), true);
		await Promise.all([page.waitForURL("**/blog/all-posts/"), archive.click()]);
		const codePointOrder = (a: string, b: string) =>
			a < b ? -1 : a > b ? 1 : 0;
		const hrefs = (await cardHrefs(page)).filter(
			(href): href is string => href !== null,
		);
		assert.deepEqual(
			hrefs.toSorted(codePointOrder),
			published.map(({ slug }) => postHref(slug)).toSorted(codePointOrder),
			"the archive lists exactly the published posts",
		);
	} finally {
		await context.close();
	}
});

it("category pages list only their own published posts", async () => {
	const geodevSlugs = published
		.filter(({ category }) => category === "Geodev")
		.map(({ slug }) => `/blog/${slug}/`);
	assert.ok(geodevSlugs.length > 3, "Geodev has more than one batch");
	const firstBatch = await readBuilt(
		"blog/category/Geodev",
		(document: Document) => ({
			links: categoryLinks(document),
			status: document.querySelector(".load-more [role=status]")?.textContent,
		}),
	);
	assert.deepEqual(firstBatch, {
		links: Array.from({ length: 3 }, () => "/blog/category/Geodev/"),
		status: `Showing 3 of ${geodevSlugs.length} articles`,
	});
	const { context, page, errors } = await openBrowsePage();
	try {
		await navigate(page, "/blog/category/Geodev/?page=999");
		await countIs(page, geodevSlugs.length);
		const codePointOrder = (a: string, b: string) =>
			a < b ? -1 : a > b ? 1 : 0;
		const hrefs = (await cardHrefs(page)).filter(
			(href): href is string => href !== null,
		);
		assert.deepEqual(
			hrefs.toSorted(codePointOrder),
			geodevSlugs.toSorted(codePointOrder),
			"every published Geodev post, and nothing else",
		);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("a reader arriving with ?searched=django sees published django posts, typing filters live, and the form searches again by GET", async () => {
	const context = await browser.newContext();
	try {
		const { page, errors } = await openSearch(context, "?searched=django");
		const django = await searchResults(page);
		assert.equal(await searchHeading(page), "Search posts");
		const searchbox = page.getByRole("searchbox", { name: "Search articles" });
		assert.equal(await searchbox.inputValue(), "django");
		assert.deepEqual(listing(django), LISTED, "django");
		assert.match(django.firstTitle ?? "", DJANGO, "a title match ranks first");

		await searchbox.fill("htmx");
		await page.waitForFunction(
			(pattern) =>
				// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- Browser-test regex comes from a fixed test constant passed by the fixture.
				new RegExp(pattern, "iu").test(
					document.querySelector(".post-card-link")?.textContent ?? "",
				),
			HTMX.source,
		);
		const typed = (await cardHrefs(page)).filter(
			(href): href is string => href !== null,
		);
		assert.notDeepEqual(new Set(typed), new Set(django.hrefs));
		await page
			.getByRole("status")
			.getByText(countLine(typed.length), { exact: true })
			.waitFor();
		assert.equal(await searchHeading(page), "Search posts");

		await Promise.all([
			page.waitForURL(
				(url) =>
					url.pathname === "/blog/search/" &&
					url.searchParams.get("searched") === "htmx",
			),
			searchbox.press("Enter"),
		]);
		await waitForHydration(page);
		const htmx = await searchResults(page);
		assert.equal(await searchHeading(page), "Search posts");
		assert.deepEqual(listing(htmx), LISTED, "htmx");
		assert.match(htmx.firstTitle ?? "", HTMX, "a title match ranks first");
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("a reader whose search query matches nothing is told so with no cards", async () => {
	const context = await browser.newContext();
	try {
		const { page, errors } = await openSearch(context, "?searched=zzzznomatch");
		const none = await searchResults(page);
		assert.equal(await searchHeading(page), "Search posts");
		assert.equal(none.count, "0 results");
		assert.deepEqual(none.hrefs, []);
		assert.equal(await page.getByText(NO_MATCH, { exact: true }).count(), 1);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("the bare search page is noindex and gives the search hint, and without JavaScript offers the archive link without a loading line", async () => {
	assert.equal(await robotsMeta("blog/search"), "noindex, follow");
	const context = await browser.newContext();
	try {
		const { page, errors } = await openSearch(context);
		const status = page.getByRole("status");
		await status.getByText(HINT, { exact: true }).waitFor();
		assert.equal(await searchHeading(page), "Search posts");
		assert.equal(await status.getAttribute("aria-busy"), null);
		assert.equal(await page.locator(".post-card").count(), 0);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
	const noScript = await browser.newContext({ javaScriptEnabled: false });
	try {
		const page = await noScript.newPage();
		await page.goto(`${site.origin}/blog/search/`);
		const status = page.getByRole("status");
		assert.equal(
			(await status.textContent())?.trim() ?? "",
			"",
			"the server render has no loading line",
		);
		assert.equal(
			await status.getAttribute("aria-busy"),
			null,
			"the status line is not busy without JavaScript",
		);
		const archive = page.getByRole("link", { name: "Browse all posts" });
		assert.equal(await archive.isVisible(), true);
		assert.equal(await archive.getAttribute("href"), "/blog/all-posts/");
	} finally {
		await noScript.close();
	}
});

it("a reader whose search index fails with 500 is told so, can browse the archive, and Try again recovers with focus on the status line", async () => {
	const context = await browser.newContext();
	try {
		let requests = 0;
		await context.route(`${site.origin}${INDEX}`, (route) => {
			requests += 1;
			return requests === 1
				? route.fulfill({ status: 500, body: "unavailable" })
				: route.continue();
		});
		const { page, errors, consoleErrors } = await openSearch(
			context,
			"?searched=django",
		);
		await page.getByText("Search couldn't load.").waitFor();
		assert.equal(
			await page
				.getByRole("link", { name: "browse all posts" })
				.getAttribute("href"),
			"/blog/all-posts/",
		);
		assert.equal(await page.locator(".post-card").count(), 0);
		await page.getByRole("button", { name: "Try again" }).click();
		const recovered = await searchResults(page);
		assert.deepEqual(listing(recovered), LISTED, "after Try again");
		assert.equal(requests, 2, "one failed index request, then one retry");
		assert.equal(await page.getByText("Search couldn't load.").count(), 0);
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute("role")),
			"status",
			"focus is on the status line, not the page",
		);
		assert.ok(
			consoleErrors.some((text) =>
				text.includes("Search index failed to load"),
			),
			`the failure is logged (console errors: ${consoleErrors.join(" | ")})`,
		);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("a stalled search index reaches its deadline, logs failure, and can be retried", async () => {
	const context = await browser.newContext();
	try {
		await context.addInitScript(() => {
			AbortSignal.timeout = () => {
				window.indexDeadline = new AbortController();
				return window.indexDeadline.signal;
			};
		});
		let requests = 0;
		let started: (() => void) | undefined;
		const firstRequest = new Promise<void>((resolve) => {
			started = resolve;
		});
		await context.route(`${site.origin}${INDEX}`, (route) => {
			requests += 1;
			if (requests === 1) {
				started?.();
				return;
			}
			return route.continue();
		});
		const { page, errors, consoleErrors } = await openSearch(
			context,
			"?searched=django",
		);
		await firstRequest;
		assert.equal(
			await page.getByRole("status").getAttribute("aria-busy"),
			"true",
		);
		await page.evaluate(() =>
			window.indexDeadline?.abort(
				new DOMException("Search index deadline exceeded", "TimeoutError"),
			),
		);
		await page.getByText("Search couldn't load.").waitFor();
		assert.equal(
			await page.getByRole("status").getAttribute("aria-busy"),
			null,
		);
		assert.equal(await page.locator(".post-card").count(), 0);
		assert.ok(
			consoleErrors.some((text) =>
				text.includes("Search index failed to load"),
			),
		);
		await page.getByRole("button", { name: "Try again" }).click();
		assert.deepEqual(listing(await searchResults(page)), LISTED);
		assert.equal(requests, 2);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("a post's heading link copies its jsolly.com address and announces every copy, and Print calls window.print", async () => {
	const context = await browser.newContext();
	try {
		await context.grantPermissions(["clipboard-read", "clipboard-write"], {
			origin: site.origin,
		});
		await stubOffOrigin(context, site.origin);
		await context.addInitScript(() => {
			window.__prints = 0;
			window.print = () => {
				window.__prints = (window.__prints ?? 0) + 1;
			};
		});
		const page = await context.newPage();
		page.setDefaultTimeout(5000);
		const errors: string[] = collectErrors(page);
		await page.goto(`${site.origin}${postHref(POST_SLUG)}`, {
			waitUntil: "load",
		});
		await waitForHydration(page);
		const status = page.locator("#heading-copy-status");
		const headingLink = page.locator(`h1#${TITLE_ID} .heading-link`);
		await headingLink.click();
		await page.waitForFunction(
			(text) =>
				document.querySelector("#heading-copy-status")?.textContent === text,
			COPIED,
		);
		assert.equal(
			await page.evaluate(() => navigator.clipboard.readText()),
			`${SITE}${postHref(POST_SLUG)}#${TITLE_ID}`,
		);
		// A second copy empties the region and fills it again, so it is
		// announced again; the message then clears on its own.
		await page.evaluate(() => {
			const statusRegion = document.querySelector("#heading-copy-status");
			if (!statusRegion) return;
			window.__statusTexts = [];
			new MutationObserver(() => {
				window.__statusTexts?.push(statusRegion.textContent ?? "");
			}).observe(statusRegion, {
				childList: true,
				characterData: true,
				subtree: true,
			});
		});
		await headingLink.click();
		await page.waitForFunction(
			(text) => window.__statusTexts?.at(-1) === text,
			COPIED,
		);
		assert.deepEqual(await page.evaluate(() => window.__statusTexts), [
			"",
			COPIED,
		]);
		await page.waitForFunction(
			() => document.querySelector("#heading-copy-status")?.textContent === "",
		);
		assert.equal(await status.getAttribute("role"), "status");
		await page.locator("#print-article").click();
		assert.equal(await page.evaluate(() => window.__prints), 1);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("heading navigation survives unavailable, permission-denied, and unexpected clipboard failures", async () => {
	const context = await browser.newContext();
	try {
		await stubOffOrigin(context, site.origin);
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
		await page.goto(`${site.origin}${postHref(POST_SLUG)}`);
		await waitForHydration(page);
		for (const failure of [
			"unavailable",
			"permission",
			"unexpected",
		] as const) {
			errors.length = 0;
			// biome-ignore lint/performance/noAwaitInLoops: each failure mode mutates navigator.clipboard sequentially on the same page.
			await page.evaluate((scenario) => {
				history.replaceState(null, "", location.pathname);
				Object.defineProperty(navigator, "clipboard", {
					configurable: true,
					value:
						scenario === "unavailable"
							? undefined
							: {
									writeText: () =>
										Promise.reject(
											scenario === "permission"
												? new DOMException("Copy denied", "NotAllowedError")
												: new Error("Clipboard service failed"),
										),
								},
				});
			}, failure);
			await page.locator(`h1#${TITLE_ID} .heading-link`).click();
			await page.waitForURL(`**/#${TITLE_ID}`);
			assert.equal(
				await page.locator("#heading-copy-status").textContent(),
				"",
			);
			assert.equal(
				errors.length,
				failure === "unexpected" ? 1 : 0,
				`${failure}: unexpected clipboard failures log once; unavailable/denied stay quiet`,
			);
		}
	} finally {
		await context.close();
	}
});
