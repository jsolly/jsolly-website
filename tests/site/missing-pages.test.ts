// A link to a page that does not exist: a visitor gets the site's not-found
// page and a way on, and an agent gets the same answer as Markdown.
import assert from "node:assert/strict";
import { SITE_SEARCH_MARKDOWN } from "../../src/content/constants.ts";
import {
	collectErrors,
	stubOffOrigin,
	waitForHydration,
} from "../helpers/browser.ts";
import { DESKTOP, it } from "../helpers/fixtures.ts";
import { markdownAnswer } from "./site.helpers.ts";

const MISSING_PAGE = "/blog/a-post-that-never-existed/";

it("A visitor who follows a broken link gets the not-found page and can go home from it", async ({
	site,
	browser,
}) => {
	const context = await browser.newContext({ viewport: DESKTOP });
	try {
		await stubOffOrigin(context, site.origin);
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
		const response = await page.goto(`${site.origin}${MISSING_PAGE}`);
		assert.equal(response?.status(), 404);
		await waitForHydration(page);
		const nextSteps = page.getByRole("navigation", {
			name: "Suggested next steps",
		});
		await nextSteps.getByRole("link", { name: "Home", exact: true }).click();
		await page.waitForURL(`${site.origin}/`);
		assert.deepEqual(errors, [], "no page errors");
	} finally {
		await context.close();
	}
});

it("An agent asking for a missing page gets a Markdown not-found answer that ends with the site search", async ({
	site,
}) => {
	const answer = await markdownAnswer(site.origin, MISSING_PAGE);
	assert.equal(answer.status, 404);
	assert.match(answer.contentType, /^text\/markdown/u);
	assert.match(answer.body, /^# Not found\n/u);
	assert.ok(answer.body.endsWith(SITE_SEARCH_MARKDOWN));
});
