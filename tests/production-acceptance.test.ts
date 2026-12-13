// The Production smoke workflow's suite (TEST_SUITE=production): the live
// site against the release the workflow names in its environment. This entry
// binds the real network, browser, clock and timers.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { it } from "vitest";
import { parseSmokeRequest, runSmoke } from "../monitoring/production-smoke.ts";
import {
	PRODUCTION_ORIGIN,
	productionScenario,
	verifyClientErrorForwarding,
} from "../monitoring/production-smoke-scenario.ts";

// The workflow uploads this directory whether or not the run passes.
const ARTIFACTS = fileURLToPath(
	new URL("../production-smoke-artifacts/", import.meta.url),
);
const deadline = (ms: number) => AbortSignal.timeout(ms);

it("the intended production release passes public navigation, content and recipe worker acceptance", async () => {
	const receipt = await runSmoke({
		scenario: productionScenario(PRODUCTION_ORIGIN),
		request: parseSmokeRequest(process.env),
		artifactsDir: ARTIFACTS,
		deps: {
			fetch,
			launch: () => chromium.launch(),
			clock: { now: () => Date.now() },
			timers: {
				after: (delayMs, callback) => {
					const timer = setTimeout(callback, delayMs);
					return () => clearTimeout(timer);
				},
			},
			deadline,
		},
	});
	process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
	assert.equal(receipt.success, true, receipt.errors.join("\n"));
});

// biome-ignore lint/suspicious/useExpect: verifyClientErrorForwarding makes the Node assertion itself.
it("production client-error reports still reach CloudWatch", async () => {
	await verifyClientErrorForwarding(PRODUCTION_ORIGIN, { fetch, deadline });
});
