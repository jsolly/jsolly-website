import assert from "node:assert/strict";
import { postHref } from "../../src/lib/blog/urls.ts";
import { waitForHydration } from "../browser.helpers.ts";
import { publishedPosts, robotsMeta } from "../built-site.helpers.ts";
import { it as suiteIt } from "../suite.helpers.ts";
import {
	cardHrefs,
	countLine,
	listing,
	openSearch,
	searchHeading,
	searchResults,
} from "./blog-browser.helpers.ts";

const DJANGO = /django/iu;
const HTMX = /htmx/iu;
const NO_MATCH = "No articles matched. Try a shorter phrase or another topic.";
const HINT =
	"Search titles and article text. Partial words and small typos work too.";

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

const it = suiteIt
	.extend(
		"published",
		{ scope: "file" },
		// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; the posts have none.
		async ({}) => publishedPosts(),
	)
	.extend(
		"publishedHrefs",
		{ scope: "file" },
		({ published }) => new Set(published.map((post) => postHref(post.slug))),
	);

it("a reader arriving with ?searched=django sees published django posts, typing filters live, and the form searches again by GET", async ({
	site,
	browser,
	publishedHrefs,
}) => {
	const context = await browser.newContext();
	try {
		const { page, errors } = await openSearch(
			site,
			context,
			"?searched=django",
		);
		const django = await searchResults(page);
		assert.equal(await searchHeading(page), "Search posts");
		const searchbox = page.getByRole("searchbox", { name: "Search articles" });
		assert.equal(await searchbox.inputValue(), "django");
		assert.deepEqual(listing(publishedHrefs, django), LISTED, "django");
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
		assert.deepEqual(listing(publishedHrefs, htmx), LISTED, "htmx");
		assert.match(htmx.firstTitle ?? "", HTMX, "a title match ranks first");
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("a reader whose search query matches nothing is told so with no cards", async ({
	site,
	browser,
}) => {
	const context = await browser.newContext();
	try {
		const { page, errors } = await openSearch(
			site,
			context,
			"?searched=zzzznomatch",
		);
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

it("the bare search page is noindex and gives the search hint, and without JavaScript offers the archive link without a loading line", async ({
	site,
	browser,
}) => {
	assert.equal(await robotsMeta("blog/search"), "noindex, follow");
	const context = await browser.newContext();
	try {
		const { page, errors } = await openSearch(site, context);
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
