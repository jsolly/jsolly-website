// What an agent reads: a page answers Markdown at its own URL when asked, and
// the same URL still answers its HTML page.
import assert from "node:assert/strict";
import { SITE_SEARCH_MARKDOWN } from "../../src/content/constants.ts";
import { it } from "../helpers/fixtures.ts";
import {
	builtPostMarkdown,
	htmlAnswer,
	markdownAnswer,
	variesOnAccept,
} from "./site.helpers.ts";

const POST = "12-questions-you-should-ask-at-your-next-interview";
// A sentence of the post's own body (src/content/blog/posts/).
const POST_SENTENCE = "What is your Dev to QA ratio?";

it("An agent asking a blog post for Markdown gets the post's Markdown at the same URL, which still serves the page as HTML", async ({
	site,
}) => {
	const path = `/blog/${POST}/`;
	const answer = await markdownAnswer(site.origin, path);
	assert.equal(answer.status, 200);
	assert.match(answer.contentType, /^text\/markdown/u);
	assert.equal(variesOnAccept(answer.vary), true, `Vary: ${answer.vary}`);
	assert.equal(answer.body, await builtPostMarkdown(POST));
	assert.ok(answer.body.includes(POST_SENTENCE), "the article's text");

	const page = await htmlAnswer(site.origin, path);
	assert.equal(page.status, 200);
	assert.match(page.contentType, /^text\/html/u);
});

it("An agent asking /about/ for Markdown gets a Markdown page that ends with the site search, while the URL still serves the page as HTML", async ({
	site,
}) => {
	const answer = await markdownAnswer(site.origin, "/about/");
	assert.equal(answer.status, 200);
	assert.match(answer.contentType, /^text\/markdown/u);
	assert.equal(variesOnAccept(answer.vary), true, `Vary: ${answer.vary}`);
	assert.match(answer.body, /^# .*John Solly/u);
	assert.ok(answer.body.endsWith(SITE_SEARCH_MARKDOWN));

	const page = await htmlAnswer(site.origin, "/about/");
	assert.equal(page.status, 200);
	assert.match(page.contentType, /^text\/html/u);
});
