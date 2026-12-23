// The Production sanity workflow's suite (TEST_SUITE=production): the live
// site against the release the workflow names in its environment.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { it } from "vitest";
import {
	parseSanityRequest,
	runSanity,
} from "../../monitoring/production-sanity.ts";
import {
	productionScenario,
	verifyClientErrorForwarding,
} from "../../monitoring/production-sanity-scenario.ts";
import { SITE_ORIGIN } from "../../src/content/constants.ts";

// The workflow uploads this directory whether or not the run passes.
const ARTIFACTS = fileURLToPath(
	new URL("../../production-sanity-artifacts/", import.meta.url),
);

it("A visitor can browse the live site's pages, blog and recipes, and install the recipe app", {
	// Above the check's own readiness (120 s) and behavior (90 s) deadlines plus its failure screenshots and traces, so a slow site still gets its receipt; about 15 s when healthy.
	timeout: 300_000,
}, async () => {
	const receipt = await runSanity({
		scenario: productionScenario(SITE_ORIGIN),
		request: parseSanityRequest(process.env),
		artifactsDir: ARTIFACTS,
		launch: () => chromium.launch(),
	});
	process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
	assert.equal(receipt.success, true, receipt.errors.join("\n"));
});

// biome-ignore lint/suspicious/useExpect: verifyClientErrorForwarding makes the Node assertion itself.
it("A visitor's browser errors still reach the site's error log", async () => {
	await verifyClientErrorForwarding();
});
