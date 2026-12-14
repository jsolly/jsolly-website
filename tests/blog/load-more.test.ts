import assert from "node:assert/strict";
import { publishedPosts } from "../built-site.helpers.ts";
import { PHONE, it as suiteIt } from "../suite.helpers.ts";
import {
	appendByScrolling,
	cardHrefs,
	countIs,
	focusedOn,
	loadMore,
	loadMoreVisibility,
	navigate,
	openBrowsePage,
} from "./blog-browser.helpers.ts";

// Tall enough that the load-more area stays in reach after every batch.
const TALL = { width: 1280, height: 6000 };

const it = suiteIt.extend(
	"published",
	{ scope: "file" },
	// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; the posts have none.
	async ({}) => publishedPosts(),
);

it("scrolling pauses after the automatic budget, keyboard loading resumes, and returning preserves loaded articles", {
	timeout: 30_000,
}, async ({ site, browser, published }) => {
	const { context, page, errors } = await openBrowsePage(browser, site);
	try {
		await navigate(site, page);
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
		await focusedOn(page, 12);
		await appendByScrolling(page, 18);
		await appendByScrolling(page, 21);
		await appendByScrolling(page, 24);
		// The renewed budget is spent: reaching Load more again loads nothing.
		await page.locator(".load-more-button.paused").waitFor();
		await page.evaluate(() => window.scrollTo(0, 0));
		await loadMoreVisibility(page, false);
		await page.locator(".load-more").scrollIntoViewIfNeeded();
		await loadMoreVisibility(page, true);
		assert.equal(await page.locator(".post-card").count(), 24);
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
		await navigate(site, page, "/blog/?page=3");
		await countIs(page, 9);
		await navigate(site, page, "/blog/?page=999");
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

it("a phone keyboard user presses Load more for the next three posts, and focus lands on the first new one", async ({
	site,
	browser,
}) => {
	const { context, page, errors } = await openBrowsePage(browser, site, {
		viewport: PHONE,
	});
	try {
		await navigate(site, page);
		await countIs(page, 3);
		await loadMore(page).focus();
		await loadMoreVisibility(page, true);
		// The three posts stay as they are until the reader presses the button.
		assert.equal(await page.locator(".post-card").count(), 3);
		await page.keyboard.press("Enter");
		await countIs(page, 6);
		assert.equal(new URL(page.url()).searchParams.get("page"), "2");
		await focusedOn(page, 3);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

// The tall viewport keeps every batch in reach, so its observer reports the
// load-more area once, as intersecting, and never again.
it("a viewport taller than a batch fills automatically up to the budget, then pauses for Load more", async ({
	site,
	browser,
	published,
}) => {
	const { context, page, errors } = await openBrowsePage(browser, site, {
		viewport: TALL,
	});
	try {
		await navigate(site, page);
		await page.locator(".load-more-button.paused").waitFor();
		assert.equal(await page.locator(".post-card").count(), 12);
		assert.equal(new URL(page.url()).searchParams.get("page"), "4");
		assert.equal(
			await page.getByRole("status").textContent(),
			`Showing 12 of ${published.length} articles`,
		);
		assert.equal(await loadMore(page).isVisible(), true);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("clicking the paused Load more appends the next batch in the same document, focuses its first card, and renews the budget", async ({
	site,
	browser,
}) => {
	const { context, page, errors } = await openBrowsePage(browser, site, {
		viewport: TALL,
	});
	try {
		await navigate(site, page);
		await page.locator(".load-more-button.paused").waitFor();
		const documentStarted = await page.evaluate(() => performance.timeOrigin);
		await loadMore(page).click();
		await countIs(page, 15);
		assert.equal(new URL(page.url()).searchParams.get("page"), "5");
		assert.equal(
			await page.evaluate(() => performance.timeOrigin),
			documentStarted,
			"Load more stays in the same document",
		);
		await focusedOn(page, 12);
		assert.equal(await page.locator(".load-more-button.paused").count(), 0);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});
