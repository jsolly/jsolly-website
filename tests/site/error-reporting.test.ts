// A page error reaches monitoring: the browser posts a report that names what
// kind of failure happened, on which page, and a sanitized cause. A failure no
// reader met stays quiet. An automated browser that is not a known crawler
// still reports.
import assert from "node:assert/strict";
import { fieldsOf } from "../../src/lib/guards.ts";
import { waitForHydration } from "../helpers/browser.ts";
import { builtRelease } from "../helpers/built-site.ts";
import { it } from "../helpers/fixtures.ts";
import {
	openAsProduction,
	raiseUncaught,
	UNCAUGHT_MESSAGE,
} from "./site.helpers.ts";

const PAGE = "/about/";
const SEARCH_CRAWLER =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot";
const CLAUDE_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; Claude-Agent/1.0";
const REPORTER_MODULE = /\/report-error-client\.[^/]+\.js$/u;
const SOURCE_PATH = /^\//u;
const REPORT_KEYS = new Set([
	"category",
	"page",
	"causeName",
	"causeMessage",
	"source",
	"line",
	"column",
	"release",
]);
// Longer than a report takes to leave once its page's reporter has loaded.
const REPORT_GRACE_MS = 1000;

it("A visitor's browser reports an uncaught page error to monitoring with its kind, page and sanitized cause", async ({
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
		const [report] = await Promise.all([nextReport(), raiseUncaught(page)]);
		const body = fieldsOf(report);
		const {
			category,
			page: reportedPage,
			causeName,
			causeMessage,
			source,
			release,
		} = body;
		assert.deepEqual(
			Object.keys(body).filter((key) => !REPORT_KEYS.has(key)),
			[],
		);
		assert.equal(category, "client-runtime");
		assert.equal(reportedPage, PAGE);
		assert.equal(causeName, "Error");
		assert.equal(typeof causeMessage, "string");
		assert.equal(String(causeMessage).includes(UNCAUGHT_MESSAGE), true);
		assert.equal(typeof source, "string");
		assert.match(String(source), SOURCE_PATH);
		assert.equal(String(source).includes("?"), false);
		assert.equal(release, await builtRelease());
	} finally {
		await close();
	}
});

it("A Claude-Agent browser reports an uncaught page error instead of staying quiet", async ({
	site,
	browser,
}) => {
	const { page, nextReport, close } = await openAsProduction(
		browser,
		site.origin,
		PAGE,
		{ userAgent: CLAUDE_AGENT },
	);
	try {
		await waitForHydration(page);
		const [report] = await Promise.all([nextReport(), raiseUncaught(page)]);
		const {
			category,
			page: reportedPage,
			causeName,
			causeMessage,
		} = fieldsOf(report);
		assert.equal(category, "client-runtime");
		assert.equal(reportedPage, PAGE);
		assert.equal(causeName, "Error");
		assert.equal(String(causeMessage).includes(UNCAUGHT_MESSAGE), true);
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
			raiseUncaught(page),
		]);
		await page.waitForTimeout(REPORT_GRACE_MS);
		assert.deepEqual(reports, []);
	} finally {
		await close();
	}
});
