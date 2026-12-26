// A page error reaches monitoring: the browser posts a report that names only
// what kind of failure happened and on which page. A failure no reader met, or
// one the page already tells the reader how to fix, stays quiet.
import assert from "node:assert/strict";
import { waitForHydration } from "../helpers/browser.ts";
import { it } from "../helpers/fixtures.ts";
import { openAsProduction } from "./site.helpers.ts";

const PAGE = "/about/";
// docs/client-errors.md: an uncaught error is reported as client-runtime.
const UNCAUGHT_ERROR_REPORT = { category: "client-runtime", page: PAGE };
const SEARCH_CRAWLER =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot";
const REPORTER_MODULE = /\/report-error-client\.[^/]+\.js$/u;
const SUMMARY_LIBRARY = /^\/recipes\/data\/summaries\/library-/u;
// Longer than a report takes to leave once its page's reporter has loaded.
const REPORT_GRACE_MS = 1000;

it("A visitor's browser reports an uncaught page error to monitoring by its kind and page alone", async ({
	site,
	browser,
}) => {
	const { page, nextReport, close } = await openAsProduction(
		browser,
		site.origin,
		PAGE,
	);
	try {
		await waitForHydration(page);
		const [report] = await Promise.all([
			nextReport(),
			// What a broken script does: an error nothing catches, whose message
			// must stay on the device.
			page.evaluate(() => {
				setTimeout(() => {
					throw new Error("text a visitor typed");
				});
			}),
		]);
		assert.deepEqual(report, UNCAUGHT_ERROR_REPORT);
	} finally {
		await close();
	}
});

// The reporter answers a crawler's failure without a request, so nothing marks
// the moment a report would have gone; loading the reporter does.
it("A search crawler's script error sends no report", async ({
	site,
	browser,
}) => {
	const { page, reports, close } = await openAsProduction(
		browser,
		site.origin,
		PAGE,
		{ userAgent: SEARCH_CRAWLER },
	);
	try {
		await waitForHydration(page);
		await Promise.all([
			page.waitForResponse((response) =>
				REPORTER_MODULE.test(new URL(response.url()).pathname),
			),
			page.evaluate(() => {
				setTimeout(() => {
					throw new Error("a failure only the crawler met");
				});
			}),
		]);
		await page.waitForTimeout(REPORT_GRACE_MS);
		assert.deepEqual(reports, []);
	} finally {
		await close();
	}
});

it("A reader whose recipe page is older than the live site is told to update, and monitoring hears nothing", async ({
	site,
	browser,
}) => {
	const { page, reports, close } = await openAsProduction(
		browser,
		site.origin,
		"/recipes/meals/",
		{ gone: SUMMARY_LIBRARY },
	);
	try {
		await page
			.getByRole("alert")
			.filter({ hasText: "This recipe library version is no longer available" })
			.waitFor();
		assert.equal(
			await page.getByRole("button", { name: "Check for update" }).count(),
			1,
		);
		await page.waitForTimeout(REPORT_GRACE_MS);
		assert.deepEqual(reports, []);
	} finally {
		await close();
	}
});
