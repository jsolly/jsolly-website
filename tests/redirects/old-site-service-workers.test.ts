// Two origins stand in for the cutover. Origin A first plays the old
// blogthedata.com: a cache-first recipe worker, like the retired ones (same
// script URLs, scopes and cache prefixes), precaches a page and controls it.
// Origin A then switches to the legacy redirect project: the files in
// legacy/blogthedata/public with the headers and 301s that vercel.json
// compiles to, pointed at origin B instead of www.jsolly.com. The browser's
// update check must install the kill-switch, which empties the caches,
// unregisters and reloads the tab onto origin B's mapped page.
import assert from "node:assert/strict";
import { it as suiteIt } from "../helpers/fixtures.ts";
import {
	afterRetirement,
	createCutoverHarness,
	LANDING_TIMEOUT_MS,
	openUnderOldWorker,
	RECIPE_POST,
} from "./redirects.helpers.ts";

const it = suiteIt.extend(
	"harness",
	{ scope: "file" },
	// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; the harness has none.
	async ({}, { onCleanup }) => {
		const harness = await createCutoverHarness();
		onCleanup(() => harness.close());
		return harness;
	},
);

// The old site's page title, as the tab shows it while a worker serves it.
const OLD_TITLE = "Recipes on blogthedata.com";
// Chromium's error for a navigation nothing answers with the network gone.
const OFFLINE_FAILURE = /net::ERR_INTERNET_DISCONNECTED/u;

it("A visitor with an old blogthedata.com recipe tab lands on jsolly.com once the old site's worker updates", async ({
	harness,
	browser,
}) => {
	const context = await browser.newContext();
	try {
		const { page, offline } = await openUnderOldWorker(
			harness,
			context,
			"/recipes/meals/",
		);
		assert.deepEqual(offline, { title: OLD_TITLE });
		harness.setLegacyMode(true);
		// Fire the update check without awaiting it: the kill-switch navigates
		// this tab away, which would destroy an awaited evaluation's context.
		await page.evaluate(() => {
			void navigator.serviceWorker
				.getRegistration()
				.then((registration) => registration?.update());
		});
		await page.waitForURL(`${harness.origins.jsolly}/recipes/meals/`, {
			timeout: LANDING_TIMEOUT_MS,
		});
		const retired = await afterRetirement(harness, context, "/recipes/meals/");
		assert.ok("failure" in retired, `still served: ${JSON.stringify(retired)}`);
		assert.match(retired.failure, OFFLINE_FAILURE);
	} finally {
		await context.close();
	}
});

it("A visitor reloading the old blogthedata.com recipe post lands on jsolly.com /recipes/", async ({
	harness,
	browser,
}) => {
	const context = await browser.newContext();
	try {
		const { page, offline } = await openUnderOldWorker(
			harness,
			context,
			RECIPE_POST,
		);
		assert.deepEqual(offline, { title: OLD_TITLE });
		harness.setLegacyMode(true);
		// The cached page answers the reload; the navigation's update check
		// then installs the kill-switch.
		await page.reload({ waitUntil: "commit" });
		await page.waitForURL(`${harness.origins.jsolly}/recipes/`, {
			timeout: LANDING_TIMEOUT_MS,
		});
		const retired = await afterRetirement(harness, context, RECIPE_POST);
		assert.ok("failure" in retired, `still served: ${JSON.stringify(retired)}`);
		assert.match(retired.failure, OFFLINE_FAILURE);
	} finally {
		await context.close();
	}
});
