// The production smoke runner's contract up to the browser: the request it
// accepts, the origins and worker paths it refuses, and the readiness wait
// it bounds, each driven through its real seams with fake time and no
// network. tests/built/production-smoke.test.ts runs the browser half.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	parseSmokeRequest,
	runSmoke,
	type SmokeDeadlines,
	type SmokeDeps,
	type SmokeReceipt,
	type SmokeScenario,
} from "../../monitoring/production-smoke.ts";
import {
	PRODUCTION_ORIGIN,
	productionScenario,
} from "../../monitoring/production-smoke-scenario.ts";
import { createFakeTime, type FakeTime } from "../support/fake-ports.ts";

const RELEASE_SHA = "ab12".repeat(10);
const REQUEST = { requestId: "deployment-42", releaseSha: RELEASE_SHA };
const DEADLINES: SmokeDeadlines = {
	readinessMs: 30_000,
	pollMs: 10_000,
	behaviorMs: 60_000,
	requestMs: 5_000,
};
const NOT_LAUNCHED = "the run must not launch a browser";

let artifactsDir: string;

beforeEach(async () => {
	artifactsDir = await mkdtemp(join(tmpdir(), "production-smoke-runner-"));
});

afterEach(async () => {
	await rm(artifactsDir, { recursive: true, force: true });
});

/** A deployment that never answers: every fetch fails as an unreachable host does. */
function unreachable(time: FakeTime) {
	const requests: { readonly url: string; readonly at: number }[] = [];
	const bounds: number[] = [];
	const deps: SmokeDeps = {
		fetch: (url) => {
			requests.push({ url, at: time.now() });
			return Promise.reject(new TypeError("fetch failed"));
		},
		launch: () => Promise.reject(new Error(NOT_LAUNCHED)),
		clock: time,
		timers: time,
		deadline: (ms) => {
			bounds.push(ms);
			return new AbortController().signal;
		},
	};
	return { deps, requests, bounds };
}

/** `run`'s receipt, moving fake time one poll at a time until it settles. */
async function settled(
	time: FakeTime,
	run: Promise<SmokeReceipt>,
): Promise<SmokeReceipt> {
	const receipt = await Promise.race([
		run,
		time.advance(DEADLINES.pollMs).then(() => null),
	]);
	return receipt ?? settled(time, run);
}

async function writtenReceipt(): Promise<unknown> {
	return JSON.parse(await readFile(join(artifactsDir, "receipt.json"), "utf8"));
}

describe("smoke request", () => {
	it("accepts a request id and a full release SHA from the workflow's environment", () => {
		assert.deepEqual(
			parseSmokeRequest({
				PRODUCTION_SMOKE_REQUEST_ID: "daily-123",
				PRODUCTION_SMOKE_RELEASE_SHA: RELEASE_SHA,
			}),
			{ requestId: "daily-123", releaseSha: RELEASE_SHA },
		);
	});

	it("refuses a missing, unsafe or overlong request id", () => {
		for (const requestId of [undefined, "", "a b", "../x", "x".repeat(101)]) {
			assert.throws(
				() =>
					parseSmokeRequest({
						PRODUCTION_SMOKE_REQUEST_ID: requestId,
						PRODUCTION_SMOKE_RELEASE_SHA: RELEASE_SHA,
					}),
				{ message: /^PRODUCTION_SMOKE_REQUEST_ID must be/u },
			);
		}
	});

	it("refuses a missing, short or uppercase release SHA", () => {
		for (const releaseSha of [
			undefined,
			RELEASE_SHA.slice(0, 7),
			RELEASE_SHA.toUpperCase(),
		]) {
			assert.throws(
				() =>
					parseSmokeRequest({
						PRODUCTION_SMOKE_REQUEST_ID: "daily-123",
						PRODUCTION_SMOKE_RELEASE_SHA: releaseSha,
					}),
				{ message: /^PRODUCTION_SMOKE_RELEASE_SHA must be/u },
			);
		}
	});
});

describe("smoke runner before the browser", () => {
	it("polls an unreachable release until its readiness deadline, each request bounded, and never launches a browser", async () => {
		const time = createFakeTime(1_000);
		const { deps, requests, bounds } = unreachable(time);
		const receipt = await settled(
			time,
			runSmoke({
				scenario: productionScenario(PRODUCTION_ORIGIN),
				request: REQUEST,
				artifactsDir,
				deps,
				deadlines: DEADLINES,
			}),
		);
		const first = requests[0]?.at ?? Number.NaN;
		assert.deepEqual(
			requests.map(({ url, at }) => ({ url, after: at - first })),
			[0, 10_000, 20_000, 30_000].map((after) => ({
				url: `${PRODUCTION_ORIGIN}/`,
				after,
			})),
		);
		assert.deepEqual(bounds, [5_000, 5_000, 5_000, 5_000]);
		assert.deepEqual(receipt, {
			...REQUEST,
			observations: [],
			errors: ["Error: Readiness deadline: TypeError: fetch failed"],
			success: false,
		});
		assert.deepEqual(await writtenReceipt(), receipt);
	});

	it("refuses an origin that is not https before any request", async () => {
		for (const origin of [
			"http://www.jsolly.com",
			"ftp://www.jsolly.com",
			"https://www.jsolly.com/blog/",
			"not a url",
		]) {
			const time = createFakeTime();
			const { deps, requests } = unreachable(time);
			// biome-ignore lint/performance/noAwaitInLoops: each origin gets its own run and receipt.
			const receipt = await runSmoke({
				scenario: productionScenario(origin),
				request: REQUEST,
				artifactsDir,
				deps,
				deadlines: DEADLINES,
			});
			assert.equal(receipt.success, false, origin);
			assert.match(
				receipt.errors.join("\n"),
				/^Error: Smoke origin .+ must (?:use HTTPS|be a bare origin)\.$/u,
			);
			assert.deepEqual(requests, [], origin);
		}
	});

	it("refuses a worker page outside its scope, or a scope off the origin, before any request", async () => {
		const base = productionScenario(PRODUCTION_ORIGIN);
		const cases: readonly [SmokeScenario["serviceWorker"], RegExp][] = [
			[
				{ ...base.serviceWorker, page: "/blog/" },
				/^Error: Service worker page must be inside its directory scope$/u,
			],
			[
				{ ...base.serviceWorker, scope: "https://example.com/recipes/" },
				/^Error: Noncanonical service worker scope: /u,
			],
			[
				{ ...base.serviceWorker, script: "/recipes/service-worker.js?v=1" },
				/^Error: Noncanonical service worker script: /u,
			],
		];
		for (const [serviceWorker, reason] of cases) {
			const time = createFakeTime();
			const { deps, requests } = unreachable(time);
			// biome-ignore lint/performance/noAwaitInLoops: each case gets its own run and receipt.
			const receipt = await runSmoke({
				scenario: { ...base, serviceWorker },
				request: REQUEST,
				artifactsDir,
				deps,
				deadlines: DEADLINES,
			});
			assert.equal(receipt.success, false);
			assert.match(receipt.errors.join("\n"), reason);
			assert.deepEqual(requests, []);
		}
	});

	it("accepts http only on a loopback host, where a local deployment runs", async () => {
		const time = createFakeTime();
		const { deps, requests } = unreachable(time);
		const receipt = await settled(
			time,
			runSmoke({
				scenario: productionScenario("http://127.0.0.1:4321"),
				request: REQUEST,
				artifactsDir,
				deps,
				deadlines: DEADLINES,
			}),
		);
		assert.equal(requests[0]?.url, "http://127.0.0.1:4321/");
		assert.deepEqual(receipt.errors, [
			"Error: Readiness deadline: TypeError: fetch failed",
		]);
	});
});
