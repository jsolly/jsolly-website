// What an agent reads: every page answers Markdown at its own URL when asked,
// and the same URL still gives a browser the HTML page.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SITE_SEARCH_MARKDOWN } from "../../src/content/constants.ts";
import { DIST } from "../helpers/built-site.ts";
import { it } from "../helpers/fixtures.ts";
import { htmlAnswer, markdownAnswer } from "./site.helpers.ts";

const POST = "12-questions-you-should-ask-at-your-next-interview";

it("An agent asking a blog post for Markdown gets the post's Markdown at the same URL, while a browser gets the page", async ({
	site,
}) => {
	const path = `/blog/${POST}/`;
	const answer = await markdownAnswer(site.origin, path);
	assert.equal(answer.status, 200);
	assert.match(answer.contentType, /^text\/markdown/u);
	assert.match(answer.vary, /Accept/u);
	assert.equal(
		answer.body,
		await readFile(join(DIST, "blog", `${POST}.md`), "utf8"),
	);

	const page = await htmlAnswer(site.origin, path);
	assert.equal(page.status, 200);
	assert.match(page.contentType, /^text\/html/u);
});

it("An agent asking /about/ for Markdown gets a Markdown page that ends with the site search, while a browser gets the page", async ({
	site,
}) => {
	const answer = await markdownAnswer(site.origin, "/about/");
	assert.equal(answer.status, 200);
	assert.match(answer.contentType, /^text\/markdown/u);
	assert.match(answer.vary, /Accept/u);
	assert.match(answer.body, /^# .*John Solly/u);
	assert.ok(answer.body.endsWith(SITE_SEARCH_MARKDOWN));

	const page = await htmlAnswer(site.origin, "/about/");
	assert.equal(page.status, 200);
	assert.match(page.contentType, /^text\/html/u);
});
