import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import {
	parseSanityRequest,
	runSanity,
} from "../../monitoring/production-sanity.ts";
import { productionScenario } from "../../monitoring/production-sanity-scenario.ts";
import { builtRelease } from "../helpers/built-site.ts";
import { it } from "../helpers/fixtures.ts";

// Where a failed run keeps its receipt, screenshots and traces.
const KEPT = fileURLToPath(
	new URL("../../test-results/production-sanity-built/", import.meta.url),
);

it("A visitor can browse the built site's pages, blog and recipes, and install the recipe app, as the production sanity check sees it", {
	// The whole production scenario in two browser contexts, recipe worker install included: 10-16 s locally.
	// Above the check's own 120 s readiness and 90 s behavior deadlines plus its failure screenshots and traces, so a slow run still gets its receipt.
	timeout: 300_000,
}, async ({ site }) => {
	await rm(KEPT, { recursive: true, force: true });
	// The service worker scripts each browser context started, by context.
	const workersByContext: string[][] = [];
	try {
		const sha = await builtRelease();
		const receipt = await runSanity({
			scenario: productionScenario(site.origin),
			request: parseSanityRequest({
				PRODUCTION_SANITY_REQUEST_ID: "built-site",
				PRODUCTION_SANITY_RELEASE_SHA: sha,
			}),
			artifactsDir: KEPT,
			launch: async () => {
				const browser = await launchLoopbackBrowser();
				browser.on("context", (context) => {
					const workers: string[] = [];
					workersByContext.push(workers);
					context.on("serviceworker", (started) => workers.push(started.url()));
				});
				return browser;
			},
		});
		assert.deepEqual(receipt.errors, []);
		assert.equal(receipt.success, true);
		assert.deepEqual(
			new Set(site.requests.map(({ method }) => method)),
			new Set(["GET"]),
			"the sanity check only reads",
		);
		assert.deepEqual(
			workersByContext,
			[[], [`${site.origin}/recipes/service-worker.js`]],
			"the scenario's context runs no worker; the fresh context runs the recipe worker",
		);
	} catch (error) {
		throw new Error(
			`The built-site sanity check failed; its receipt, screenshots and traces are kept in ${KEPT}`,
			{ cause: error },
		);
	}
	await rm(KEPT, { recursive: true, force: true });
});
