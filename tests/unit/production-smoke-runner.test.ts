// The production smoke runner's contract up to the browser: the request it
// accepts, the origins and worker paths it refuses, and the readiness wait
// it bounds, each driven through its real seams with fake time and no
// network; and how it tells a request that a navigation cancelled from one
// that failed, fed fake requests in the browser's event order; and the event
// journal it writes beside its receipt, fed events with fake time.
// tests/built/production-smoke.test.ts runs the browser half.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	documentNavigations,
	navigationCancellation,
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
import {
	type CaptureStep,
	captureSteps,
	createEventJournal,
	JOURNAL_FILE,
	journalJson,
	type RequestFacts,
} from "../../monitoring/smoke-journal.ts";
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

/** A fake browser request: its URL, and the answer a navigation receives. */
function fakeRequest(url: string, answer: number | null = 200) {
	return {
		url: () => url,
		method: () => "GET",
		response: () =>
			Promise.resolve(answer === null ? null : { status: () => answer }),
	};
}

type FakeRequest = ReturnType<typeof fakeRequest>;

const RELEASE_URL = `${PRODUCTION_ORIGIN}/release.json`;
// Any request a document sends, whatever its kind, is one a navigation can cancel.
const MODULE_URL = `${PRODUCTION_ORIGIN}/_astro/recipe-summary.Bvruh6iz.js`;
const SUMMARIES_URL = `${PRODUCTION_ORIGIN}/recipes/data/summaries/library-${RELEASE_SHA}.json`;
const IMAGE_URL = `${PRODUCTION_ORIGIN}/_astro/salmon.webp`;
const ABORTED = "net::ERR_ABORTED";

describe("requests a navigation cancels", () => {
	it("blames the navigation started after the document that sent the fetch, whether its failure arrives before or after the commit", () => {
		for (const failsBeforeCommit of [true, false]) {
			const documents = documentNavigations<FakeRequest>();
			const home = fakeRequest(`${PRODUCTION_ORIGIN}/`);
			const about = fakeRequest(`${PRODUCTION_ORIGIN}/about/`);
			const release = fakeRequest(RELEASE_URL);
			documents.navigating(home);
			documents.committed();
			documents.sent(release);
			documents.navigating(about);
			if (!failsBeforeCommit) documents.committed();
			assert.equal(documents.leaving(release), about);
		}
	});

	it("blames a navigation that was already under way when the leaving document sent the fetch", () => {
		const documents = documentNavigations<FakeRequest>();
		const about = fakeRequest(`${PRODUCTION_ORIGIN}/about/`);
		const release = fakeRequest(RELEASE_URL);
		documents.navigating(fakeRequest(`${PRODUCTION_ORIGIN}/`));
		documents.committed();
		documents.navigating(about);
		documents.sent(release);
		documents.committed();
		assert.equal(documents.leaving(release), about);
	});

	it("blames nothing for a fetch that fails while its document is current, however many navigations came before", () => {
		const documents = documentNavigations<FakeRequest>();
		const release = fakeRequest(RELEASE_URL);
		for (const path of ["/", "/about/", "/contact/"]) {
			documents.navigating(fakeRequest(`${PRODUCTION_ORIGIN}${path}`));
			documents.committed();
		}
		documents.sent(release);
		assert.equal(documents.leaving(release), undefined);
	});

	it("blames nothing for a fetch sent after a same-document navigation while a new document was pending", () => {
		const documents = documentNavigations<FakeRequest>();
		const release = fakeRequest(RELEASE_URL);
		documents.navigating(fakeRequest(`${PRODUCTION_ORIGIN}/`));
		documents.committed();
		documents.navigating(fakeRequest(`${PRODUCTION_ORIGIN}/about/`));
		documents.committed();
		documents.sent(release);
		assert.equal(documents.leaving(release), undefined);
	});

	it("forgets a fetch once it finishes or is blamed, and never tracked one it was not told about", () => {
		const documents = documentNavigations<FakeRequest>();
		const finished = fakeRequest(RELEASE_URL);
		const failed = fakeRequest(RELEASE_URL);
		documents.navigating(fakeRequest(`${PRODUCTION_ORIGIN}/`));
		documents.committed();
		documents.sent(finished);
		documents.sent(failed);
		documents.finished(finished);
		documents.navigating(fakeRequest(`${PRODUCTION_ORIGIN}/about/`));
		assert.equal(documents.leaving(finished), undefined);
		assert.ok(documents.leaving(failed));
		assert.equal(documents.leaving(failed), undefined);
		assert.equal(
			documents.leaving(fakeRequest(`${PRODUCTION_ORIGIN}/blog/`)),
			undefined,
		);
	});

	it("records an aborted fetch whose document an answered navigation left, with that navigation as evidence", async () => {
		assert.deepEqual(
			await navigationCancellation(
				fakeRequest(RELEASE_URL),
				ABORTED,
				fakeRequest(`${PRODUCTION_ORIGIN}/about/`),
			),
			{
				source: "navigation-cancellation",
				url: RELEASE_URL,
				method: "GET",
				failure: ABORTED,
				navigation: `${PRODUCTION_ORIGIN}/about/`,
				navigationStatus: 200,
			},
		);
	});

	it("explains no fetch aborted with no navigation leaving its document, no fetch whose navigation went unanswered, and no fetch that failed any other way", async () => {
		const failed = fakeRequest(RELEASE_URL);
		const navigation = fakeRequest(`${PRODUCTION_ORIGIN}/about/`);
		assert.equal(
			await navigationCancellation(failed, ABORTED, undefined),
			null,
		);
		assert.equal(
			await navigationCancellation(
				failed,
				ABORTED,
				fakeRequest(`${PRODUCTION_ORIGIN}/about/`, null),
			),
			null,
		);
		const others = [
			"net::ERR_CONNECTION_REFUSED",
			"net::ERR_TIMED_OUT",
			"net::ERR_INTERNET_DISCONNECTED",
			"unknown failure",
		];
		assert.deepEqual(
			await Promise.all(
				others.map((failure) =>
					navigationCancellation(failed, failure, navigation),
				),
			),
			others.map(() => null),
		);
	});

	it("blames a reload for every request its document still had in flight, and nothing the reloaded document sends", () => {
		const documents = documentNavigations<FakeRequest>();
		const recipes = `${PRODUCTION_ORIGIN}/recipes/`;
		const reload = fakeRequest(recipes);
		const leftBehind = [MODULE_URL, SUMMARIES_URL, IMAGE_URL, RELEASE_URL].map(
			(url) => fakeRequest(url),
		);
		const reloaded = fakeRequest(MODULE_URL);
		documents.navigating(fakeRequest(recipes));
		documents.committed();
		for (const request of leftBehind) documents.sent(request);
		documents.navigating(reload);
		documents.committed();
		documents.sent(reloaded);
		assert.deepEqual(
			leftBehind.map((request) => documents.leaving(request)),
			leftBehind.map(() => reload),
		);
		assert.equal(documents.leaving(reloaded), undefined);
	});

	it("records any aborted request whose document an answered navigation left, naming the request's method", async () => {
		const head = { ...fakeRequest(SUMMARIES_URL), method: () => "HEAD" };
		assert.deepEqual(
			await navigationCancellation(
				head,
				ABORTED,
				fakeRequest(`${PRODUCTION_ORIGIN}/recipes/salmon/`),
			),
			{
				source: "navigation-cancellation",
				url: SUMMARIES_URL,
				method: "HEAD",
				failure: ABORTED,
				navigation: `${PRODUCTION_ORIGIN}/recipes/salmon/`,
				navigationStatus: 200,
			},
		);
	});
});

describe("event journal", () => {
	const HOME = `${PRODUCTION_ORIGIN}/`;
	const request: RequestFacts = {
		url: RELEASE_URL,
		method: "GET",
		resourceType: "fetch",
		frame: "main",
		navigation: false,
	};

	it("keeps every page and DevTools event in the order it arrives, stamped with the clock, its context and its page", async () => {
		const time = createFakeTime(1_000);
		const journal = createEventJournal(time);
		const blocked = journal.openContext("block").openPage();
		blocked.devtools({
			event: "Page.getFrameTree",
			mainFrameId: "MAIN",
			loaderId: "BLANK",
			url: "about:blank",
		});
		await time.advance(5);
		blocked.devtools({
			event: "Page.frameNavigated",
			frameId: "MAIN",
			parentId: null,
			loaderId: "HOME",
			url: HOME,
			type: "Navigation",
		});
		blocked.page({ event: "framenavigated", frame: "main", url: HOME });
		blocked.page({ event: "request", ...request });
		blocked.devtools({
			event: "Network.requestWillBeSent",
			requestId: "7.1",
			loaderId: "HOME",
			frameId: "MAIN",
			documentURL: HOME,
			url: RELEASE_URL,
			method: "GET",
			type: "Fetch",
			timestamp: 81.5,
			wallTime: 1_700_000_000.5,
			redirect: false,
		});
		await time.advance(20);
		blocked.devtools({
			event: "Network.loadingFailed",
			requestId: "7.1",
			type: "Fetch",
			errorText: ABORTED,
			canceled: true,
			blockedReason: null,
			timestamp: 81.52,
		});
		blocked.page({
			event: "requestfailed",
			...request,
			failure: ABORTED,
			leaving: null,
		});
		const allowed = journal.openContext("allow").openPage();
		allowed.page({ event: "pageerror", text: "Error: boom" });
		blocked.page({
			event: "console",
			type: "error",
			text: "Site update check failed.",
			url: HOME,
		});

		const document = journal.document();
		assert.deepEqual(document.contexts, [
			{ context: 0, serviceWorkers: "block", pages: 1 },
			{ context: 1, serviceWorkers: "allow", pages: 1 },
		]);
		assert.deepEqual(
			document.entries.map(({ seq, at, context, page, source, event }) => ({
				seq,
				at,
				context,
				page,
				source,
				event,
			})),
			[
				[1_000, 0, "devtools", "Page.getFrameTree"],
				[1_005, 0, "devtools", "Page.frameNavigated"],
				[1_005, 0, "page", "framenavigated"],
				[1_005, 0, "page", "request"],
				[1_005, 0, "devtools", "Network.requestWillBeSent"],
				[1_025, 0, "devtools", "Network.loadingFailed"],
				[1_025, 0, "page", "requestfailed"],
				[1_025, 1, "page", "pageerror"],
				[1_025, 0, "page", "console"],
			].map(([at, context, source, event], seq) => ({
				seq,
				at,
				context,
				page: 0,
				source,
				event,
			})),
		);
		assert.deepEqual(document.entries[6], {
			seq: 6,
			at: 1_025,
			context: 0,
			page: 0,
			source: "page",
			event: "requestfailed",
			url: RELEASE_URL,
			method: "GET",
			resourceType: "fetch",
			frame: "main",
			navigation: false,
			failure: ABORTED,
			leaving: null,
		});
		assert.deepEqual(document.entries[4], {
			seq: 4,
			at: 1_005,
			context: 0,
			page: 0,
			source: "devtools",
			event: "Network.requestWillBeSent",
			requestId: "7.1",
			loaderId: "HOME",
			frameId: "MAIN",
			documentURL: HOME,
			url: RELEASE_URL,
			method: "GET",
			type: "Fetch",
			timestamp: 81.5,
			wallTime: 1_700_000_000.5,
			redirect: false,
		});
	});

	it("numbers each context's pages from 0", () => {
		const journal = createEventJournal(createFakeTime());
		const context = journal.openContext("allow");
		const first = context.openPage();
		const second = context.openPage();
		second.page({ event: "pageerror", text: "second" });
		first.page({ event: "pageerror", text: "first" });
		assert.deepEqual(journal.document(), {
			contexts: [{ context: 0, serviceWorkers: "allow", pages: 2 }],
			entries: [
				{
					seq: 0,
					at: 0,
					context: 0,
					page: 1,
					source: "page",
					event: "pageerror",
					text: "second",
				},
				{
					seq: 1,
					at: 0,
					context: 0,
					page: 0,
					source: "page",
					event: "pageerror",
					text: "first",
				},
			],
		});
	});

	it("serializes as JSON with one entry per line", () => {
		const journal = createEventJournal(createFakeTime());
		const page = journal.openContext("block").openPage();
		page.page({ event: "framenavigated", frame: "main", url: HOME });
		page.page({ event: "request", ...request });
		const document = journal.document();
		const text = journalJson(document);
		assert.deepEqual(JSON.parse(text), document);
		const lines = text.split("\n");
		assert.deepEqual(
			lines.slice(1, -2).map((line) => JSON.parse(line.replace(/,$/u, ""))),
			document.entries,
		);
		assert.deepEqual(
			JSON.parse(journalJson(createEventJournal(createFakeTime()).document())),
			{
				contexts: [],
				entries: [],
			},
		);
	});

	it("runs capture steps in order until one fails, journaling that step as a capture gap and skipping the rest", async () => {
		const journal = createEventJournal(createFakeTime());
		const page = journal.openContext("block").openPage();
		const ran: string[] = [];
		const step = (name: string, fails = false): CaptureStep => [
			name,
			() => {
				ran.push(name);
				return fails
					? Promise.reject(new Error(`${name} refused`))
					: Promise.resolve();
			},
		];
		await captureSteps(page, [
			step("Runtime.enable"),
			step("Runtime.addBinding"),
		]);
		await captureSteps(page, [
			step("Network.enable"),
			step("Page.enable", true),
			step("Page.getFrameTree"),
		]);
		await captureSteps(page, []);
		assert.deepEqual(ran, [
			"Runtime.enable",
			"Runtime.addBinding",
			"Network.enable",
			"Page.enable",
		]);
		assert.deepEqual(journal.document().entries, [
			{
				seq: 0,
				at: 0,
				context: 0,
				page: 0,
				source: "devtools",
				event: "capture-gap",
				step: "Page.enable",
				error: "Error: Page.enable refused",
			},
		]);
	});

	it("is written beside the receipt of a run that fails", async () => {
		const time = createFakeTime();
		const { deps } = unreachable(time);
		const receipt = await runSmoke({
			scenario: productionScenario("http://www.jsolly.com"),
			request: REQUEST,
			artifactsDir,
			deps,
			deadlines: DEADLINES,
		});
		assert.equal(receipt.success, false);
		assert.deepEqual(
			JSON.parse(await readFile(join(artifactsDir, JOURNAL_FILE), "utf8")),
			{ contexts: [], entries: [] },
		);
	});

	it("fails the run loudly when it cannot be written, after the receipt is", async () => {
		await mkdir(join(artifactsDir, JOURNAL_FILE));
		const time = createFakeTime();
		const { deps } = unreachable(time);
		await assert.rejects(
			runSmoke({
				scenario: productionScenario("http://www.jsolly.com"),
				request: REQUEST,
				artifactsDir,
				deps,
				deadlines: DEADLINES,
			}),
			{ code: "EISDIR" },
		);
		assert.partialDeepStrictEqual(await writtenReceipt(), { success: false });
	});
});
