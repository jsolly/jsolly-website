import assert from "node:assert/strict";
import { postHref } from "../../src/lib/blog/urls.ts";
import { readBuilt } from "../helpers/built-site.ts";
import { it as suiteIt } from "../helpers/fixtures.ts";
import {
	cardHrefs,
	categoryLinks,
	countIs,
	navigate,
	openBrowsePage,
	publishedPosts,
} from "./blog.helpers.ts";

const it = suiteIt.extend(
	"published",
	{ scope: "file" },
	// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; the posts have none.
	async ({}) => publishedPosts(),
);

it("A visitor without JavaScript gets an archive link instead of Load more, and the archive lists every published post", async ({
	site,
	browser,
	published,
}) => {
	const { context, page } = await openBrowsePage(browser, site, {
		javaScriptEnabled: false,
	});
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

it("A visitor on a category page sees only that category's published posts", async ({
	site,
	browser,
	published,
}) => {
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
	const { context, page, errors } = await openBrowsePage(browser, site);
	try {
		await navigate(site, page, "/blog/category/Geodev/?page=999");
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
