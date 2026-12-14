import assert from "node:assert/strict";
import { PRODUCTION_ORIGIN } from "../../monitoring/production-sanity-scenario.ts";
import { postHref } from "../../src/lib/blog/urls.ts";
import {
	collectErrors,
	stubOffOrigin,
	waitForHydration,
} from "../helpers/browser.ts";
import { it } from "../helpers/fixtures.ts";
import { navigate, openBrowsePage } from "./blog.helpers.ts";

const POST_SLUG = "how-to-get-a-perfect-mozilla-observatory-score";
// The post's h1 id, a legacy fragment (legacy/blogthedata/fragment-ids.json).
const TITLE_ID =
	"how-i-improved-my-security-score-with-mozilla-observatory-a-guide";
const COPIED = "Heading link copied.";

it("A visitor can copy a post heading's link, and each copy is announced", async ({
	site,
	browser,
}) => {
	const context = await browser.newContext();
	try {
		await context.grantPermissions(["clipboard-read", "clipboard-write"], {
			origin: site.origin,
		});
		await stubOffOrigin(context, site.origin);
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
		await page.waitForURL(`**/#${TITLE_ID}`);
		await page.waitForFunction(
			(text) =>
				document.querySelector("#heading-copy-status")?.textContent === text,
			COPIED,
		);
		assert.equal(
			await page.evaluate(() => navigator.clipboard.readText()),
			`${PRODUCTION_ORIGIN}${postHref(POST_SLUG)}#${TITLE_ID}`,
		);
		// A second copy empties the region and fills it again, so it is
		// announced again; the message then clears on its own.
		const statusTexts = await status.evaluateHandle((statusRegion) => {
			const texts: string[] = [];
			new MutationObserver(() => {
				texts.push(statusRegion.textContent ?? "");
			}).observe(statusRegion, {
				childList: true,
				characterData: true,
				subtree: true,
			});
			return texts;
		});
		await headingLink.click();
		await page.waitForFunction(({ texts, text }) => texts.at(-1) === text, {
			texts: statusTexts,
			text: COPIED,
		});
		assert.deepEqual(await statusTexts.jsonValue(), ["", COPIED]);
		await page.waitForFunction(
			() => document.querySelector("#heading-copy-status")?.textContent === "",
		);
		assert.equal(await status.getAttribute("role"), "status");
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("A visitor can print a post with its Print button", async ({
	site,
	browser,
}) => {
	const { context, page, errors } = await openBrowsePage(browser, site);
	try {
		await navigate(site, page, postHref(POST_SLUG));
		// Headless Chromium has no print dialog: printing fires beforeprint and
		// afterprint, then returns.
		const prints = await page.evaluateHandle(() => {
			const printed = { count: 0 };
			addEventListener("afterprint", () => {
				printed.count += 1;
			});
			return printed;
		});
		await page.locator("#print-article").click();
		await page.waitForFunction((printed) => printed.count > 0, prints);
		assert.equal(await prints.evaluate(({ count }) => count), 1);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});
