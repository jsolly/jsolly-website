// A page error reaches monitoring: the browser posts a report that names only
// what kind of failure happened and on which page.
import assert from "node:assert/strict";
import { waitForHydration } from "../helpers/browser.ts";
import { it } from "../helpers/fixtures.ts";
import { openAsProduction } from "./site.helpers.ts";

const PAGE = "/about/";
// docs/client-errors.md: an uncaught error is reported as client-runtime.
const UNCAUGHT_ERROR_REPORT = { category: "client-runtime", page: PAGE };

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
