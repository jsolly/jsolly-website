import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { describe, it } from "vitest";
import type { KeyValueStore } from "../../src/lib/ports.ts";
import {
	checkDelay,
	openWatch,
	reduceWatch,
	type UpdateWatch,
	type WatchEffect,
	type WatchEvent,
} from "../../src/lib/update-watch.ts";
import {
	browserPageLifecycle,
	confirmUpdateReload,
	errorDetails,
	isReleaseId,
	type PageLifecycle,
	type PageSignal,
	parseRelease,
	type ReleaseFetch,
	type ReleaseId,
	ReleaseMetadataError,
	type ReleaseResponse,
	readRelease,
	reloadForUpdate,
	staleUpdateAttempt,
	type UpdateCheck,
	watchConnectedUpdates,
} from "../../src/lib/website-update.ts";
import {
	blockedStore,
	createFakeTime,
	memoryStore,
	recordDiagnostics,
} from "../support/fake-ports.ts";

// docs/development.md "Website updates": checks at startup, on foreground and
// reconnect events coalesced to one minute, and every five minutes with
// jitter; failures back off up to thirty minutes; eight-second release reads.
const MINUTE = 60_000;
// Jitter spreads each delay over ±10%: 0 is the earliest (-10%), ON_TIME
// lands exactly on the documented delay.
const EARLIEST = 0;
const ON_TIME = 0.5;
const ORIGIN = "https://www.jsolly.com";
const RELEASE_URL = `${ORIGIN}/release.json`;

function release(hex: string): ReleaseId {
	const id = hex.repeat(40);
	if (!isReleaseId(id)) throw new Error(`${id} is not a release id`);
	return id;
}
const A = release("a");
const B = release("b");
const C = release("c");

/**
 * A page whose visibility and connectivity a test sets. `subscribers` counts
 * subscriptions whose signal has not aborted, so a test can hold the watch to
 * the documented contract that unload removes its listeners.
 */
function fakePage() {
	const listeners = new Set<(signal: PageSignal) => void>();
	let visible = true;
	let online = true;
	const emit = (signal: PageSignal) => {
		for (const listener of [...listeners]) listener(signal);
	};
	const port: PageLifecycle = {
		connected: () => visible && online,
		online: () => online,
		subscribe(listener, signal) {
			listeners.add(listener);
			signal.addEventListener("abort", () => listeners.delete(listener), {
				once: true,
			});
		},
	};
	return {
		port,
		get subscribers() {
			return listeners.size;
		},
		focus: () => emit({ type: "resume" }),
		setVisible(next: boolean) {
			visible = next;
			emit({ type: "resume" });
		},
		setOnline(next: boolean) {
			online = next;
			emit({ type: "resume" });
		},
		hide: (persisted: boolean) => emit({ type: "hide", persisted }),
		show: () => emit({ type: "show" }),
	};
}

/**
 * Starts a watch whose check records when it ran and answers with `respond`,
 * and whose random port always returns `jitter`.
 */
function startWatch(respond: UpdateCheck, jitter: number) {
	const time = createFakeTime();
	const page = fakePage();
	const faults: unknown[] = [];
	const checks: number[] = [];
	const stop = watchConnectedUpdates(
		(signal) => {
			checks.push(time.now());
			return respond(signal);
		},
		{
			clock: time,
			timers: time,
			random: () => jitter,
			reportFault: (error) => {
				faults.push(error);
			},
			page: page.port,
		},
	);
	return { time, page, faults, checks, stop };
}

const succeed: UpdateCheck = () => Promise.resolve(true);
const fail: UpdateCheck = () => Promise.resolve(false);
/** A check that stays in flight until the watch aborts it. */
const untilAborted: UpdateCheck = (signal) =>
	new Promise((resolve) => {
		signal.addEventListener("abort", () => resolve(true));
	});

describe("connected update checks", () => {
	it("checks at startup and then every five minutes", async () => {
		const { time, checks } = startWatch(succeed, ON_TIME);
		await time.advance(15 * MINUTE);
		assert.deepEqual(
			checks,
			[0, 5, 10, 15].map((m) => m * MINUTE),
		);
	});

	it("spreads the interval by up to ten percent either way", async () => {
		const early = startWatch(succeed, EARLIEST);
		await early.time.advance(10 * MINUTE);
		assert.deepEqual(early.checks, [0, 4.5 * MINUTE, 9 * MINUTE]);

		const late = startWatch(succeed, 0.75);
		await late.time.advance(11 * MINUTE);
		assert.deepEqual(late.checks, [0, 5.25 * MINUTE, 10.5 * MINUTE]);
	});

	it("backs failures off from two minutes to at most thirty, and a success restores the interval", async () => {
		let failing = true;
		const { time, checks } = startWatch(
			() => Promise.resolve(!failing),
			ON_TIME,
		);
		await time.advance(90 * MINUTE);
		assert.deepEqual(
			checks,
			[0, 2, 6, 14, 30, 60, 90].map((m) => m * MINUTE),
		);
		failing = false;
		await time.advance(35 * MINUTE);
		assert.deepEqual(
			checks.slice(-2),
			[120, 125].map((m) => m * MINUTE),
		);
	});

	it("backs a failed check off without raising a fault: the check reported it", async () => {
		const { time, checks, faults } = startWatch(fail, ON_TIME);
		await time.advance(3 * MINUTE);
		assert.deepEqual(checks, [0, 2 * MINUTE]);
		assert.deepEqual(faults, []);
	});

	it("stops for good and raises the fault when a check rejects instead of resolving", async () => {
		const bug = new TypeError("Cannot read properties of undefined");
		const { time, page, checks, faults } = startWatch(
			() => Promise.reject(bug),
			ON_TIME,
		);
		await time.advance(0);
		assert.deepEqual(faults, [bug]);
		page.focus();
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
	});

	it("stops for good and raises the fault when a port breaks the schedule's invariants", async () => {
		const { time, page, checks, faults } = startWatch(succeed, 1);
		await time.advance(0);
		assert.equal(faults.length, 1);
		assert.ok(faults[0] instanceof RangeError);
		assert.match(faults[0].message, /jitter must be in \[0, 1\), got 1/u);
		page.focus();
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
	});

	it("never overlaps checks: a check still in flight defers the next until it ends", async () => {
		const first = Promise.withResolvers<boolean>();
		const { time, page, checks } = startWatch(() => first.promise, ON_TIME);
		await time.advance(0);
		page.focus();
		await time.advance(10 * MINUTE);
		assert.deepEqual(checks, [0]);
		first.resolve(true);
		await time.advance(5 * MINUTE);
		assert.deepEqual(checks, [0, 15 * MINUTE]);
	});

	it("coalesces foreground events to one check a minute after the last", async () => {
		const { time, page, checks } = startWatch(succeed, ON_TIME);
		await time.advance(30_000);
		page.focus();
		page.focus();
		await time.advance(29_999);
		assert.deepEqual(checks, [0]);
		await time.advance(1);
		assert.deepEqual(checks, [0, MINUTE]);

		// Long after the last check, a foreground event checks at once.
		await time.advance(3 * MINUTE);
		page.focus();
		await time.advance(0);
		assert.deepEqual(checks, [0, MINUTE, 4 * MINUTE]);
	});

	it("keeps a failure's backoff when the tab comes to the foreground", async () => {
		const { time, page, checks } = startWatch(fail, ON_TIME);
		await time.advance(30_000);
		page.focus();
		await time.advance(90_000);
		assert.deepEqual(checks, [0, 2 * MINUTE]);
	});

	it("keeps no timer while hidden or offline, and checks on return", async () => {
		const { time, page, checks } = startWatch(succeed, ON_TIME);
		await time.advance(0);
		page.setVisible(false);
		assert.equal(time.pending, 0);
		await time.advance(60 * MINUTE);
		page.setVisible(true);
		await time.advance(0);
		assert.deepEqual(checks, [0, 60 * MINUTE]);

		page.setOnline(false);
		assert.equal(time.pending, 0);
		await time.advance(60 * MINUTE);
		page.setOnline(true);
		await time.advance(0);
		assert.deepEqual(checks, [0, 60 * MINUTE, 120 * MINUTE]);
	});

	it("aborts an in-flight check when the tab hides, without counting a failure", async () => {
		let respond = untilAborted;
		const signals: AbortSignal[] = [];
		const { time, page, checks } = startWatch((signal) => {
			signals.push(signal);
			return respond(signal);
		}, ON_TIME);
		await time.advance(10_000);
		page.setVisible(false);
		assert.equal(signals[0]?.aborted, true);
		await time.advance(0);

		respond = succeed;
		page.setVisible(true);
		await time.advance(MINUTE);
		// Back in a minute (the foreground rule), not after a two-minute backoff.
		assert.deepEqual(checks, [0, MINUTE]);
	});

	it("suspends in the back/forward cache and resumes on pageshow", async () => {
		const { time, page, checks } = startWatch(succeed, ON_TIME);
		await time.advance(0);
		page.hide(true);
		assert.equal(time.pending, 0);
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
		page.show();
		await time.advance(0);
		assert.deepEqual(checks, [0, 60 * MINUTE]);
	});

	it("stops for good on unload, removing its listeners and aborting its check", async () => {
		const signals: AbortSignal[] = [];
		const { time, page, checks } = startWatch((signal) => {
			signals.push(signal);
			return untilAborted(signal);
		}, ON_TIME);
		await time.advance(0);
		page.hide(false);
		assert.equal(signals[0]?.aborted, true);
		assert.equal(page.subscribers, 0);
		assert.equal(time.pending, 0);
		// No page event can revive it.
		page.show();
		page.focus();
		page.setOnline(true);
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
	});

	it("stops when its owner calls the returned function", async () => {
		const { time, page, checks, stop } = startWatch(succeed, ON_TIME);
		await time.advance(0);
		stop();
		assert.equal(page.subscribers, 0);
		assert.equal(time.pending, 0);
		page.show();
		page.focus();
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
	});
});

describe("update watch state", () => {
	const at = (watch: UpdateWatch, ...events: WatchEvent[]) =>
		events.reduce((current, event) => reduceWatch(current, event).watch, watch);
	const effectsOf = (watch: UpdateWatch, event: WatchEvent) =>
		reduceWatch(watch, event).effects;
	const started = (now: number): WatchEvent => ({ type: "check-started", now });
	const finished = (now: number, reached: boolean): WatchEvent => ({
		type: "check-finished",
		reached,
		now,
		jitter: ON_TIME,
	});
	/** The tab hid or went offline. */
	const hidden: WatchEvent = { type: "resume", connected: false };
	const shown: WatchEvent = { type: "show", connected: true };
	const unload: WatchEvent = { type: "hide", persisted: false };

	it("is due at once in a connected new document, and never while disconnected", () => {
		assert.equal(checkDelay(openWatch(true), 0), 0);
		assert.equal(checkDelay(openWatch(false), 0), null);
	});

	it("plans the next check when one ends, and none while one runs", () => {
		const running = at(openWatch(true), started(0));
		assert.equal(checkDelay(running, 0), null);
		assert.equal(checkDelay(at(running, finished(0, true)), 0), 5 * MINUTE);
		assert.equal(checkDelay(at(running, finished(0, false)), 0), 2 * MINUTE);
	});

	it("doubles a failure backoff from two minutes and caps it at thirty", () => {
		let watch = openWatch(true);
		let now = 0;
		const delays: number[] = [];
		while (delays.length < 7) {
			watch = at(watch, started(now), finished(now, false));
			const delay = checkDelay(watch, now);
			assert.ok(delay !== null);
			delays.push(delay);
			now += delay;
		}
		assert.deepEqual(
			delays,
			[2, 4, 8, 16, 30, 30, 30].map((m) => m * MINUTE),
		);
	});

	it("aborts a running check the moment the watch stops allowing it", () => {
		const running = at(openWatch(true), started(0));
		const cached: WatchEvent = { type: "hide", persisted: true };
		const expected: [WatchEvent, WatchEffect[]][] = [
			[hidden, ["abort-check"]],
			[cached, ["abort-check"]],
			[unload, ["abort-check", "detach"]],
			[{ type: "stop" }, ["abort-check", "detach"]],
			[{ type: "resume", connected: true }, []],
		];
		for (const [event, effects] of expected)
			assert.deepEqual(effectsOf(running, event), effects, event.type);
	});

	it("calls for no abort when no check is running", () => {
		assert.deepEqual(effectsOf(openWatch(true), hidden), []);
		const idleAgain = at(openWatch(true), started(0), finished(0, true));
		assert.deepEqual(effectsOf(idleAgain, hidden), []);
		assert.deepEqual(effectsOf(idleAgain, unload), ["detach"]);
	});

	it("counts an aborted check as neither success nor failure, even if the tab returns before it settles", () => {
		const failed = at(openWatch(true), started(0), finished(0, false));
		for (const reached of [true, false]) {
			const settled = at(
				failed,
				started(2 * MINUTE),
				hidden,
				shown,
				finished(2 * MINUTE, reached),
			);
			// The two-minute backoff stands: the abort neither reset nor extended it.
			assert.equal(checkDelay(settled, 2 * MINUTE), 2 * MINUTE);
		}
	});

	it("aborts a check only once, however often the tab hides while it settles", () => {
		const aborted = at(openWatch(true), started(0), hidden);
		assert.deepEqual(effectsOf(at(aborted, shown), hidden), []);
	});

	it("brings the next check to a minute after the last on foreground, never later", () => {
		const resume: WatchEvent = { type: "resume", connected: true };
		const checked = at(openWatch(true), started(0), finished(0, true));
		assert.equal(checkDelay(at(checked, resume), 30_000), 30_000);
		assert.equal(checkDelay(at(openWatch(true), resume), 0), 0);
	});

	it("never shortens a failure backoff on foreground", () => {
		const failed = at(openWatch(true), started(0), finished(0, false));
		const resume: WatchEvent = { type: "resume", connected: true };
		assert.equal(checkDelay(at(failed, resume), 30_000), 90_000);
		assert.equal(checkDelay(at(failed, shown), 30_000), 90_000);
	});

	it("suspends in the back/forward cache and runs again when shown", () => {
		const cached = at(openWatch(true), { type: "hide", persisted: true });
		assert.equal(cached.phase, "suspended");
		assert.equal(checkDelay(cached, 0), null);
		const back = at(cached, shown);
		assert.equal(back.phase, "running");
		assert.equal(checkDelay(back, 0), 0);
	});

	it("stays stopped, calling for nothing, whatever happens after an unload or a stop", () => {
		for (const ending of [unload, { type: "stop" }] satisfies WatchEvent[]) {
			const stopped = at(openWatch(true), started(0), ending);
			assert.equal(stopped.phase, "stopped");
			const later: WatchEvent[] = [
				shown,
				{ type: "resume", connected: true },
				finished(MINUTE, true),
				{ type: "stop" },
			];
			for (const event of later)
				assert.deepEqual(reduceWatch(stopped, event), {
					watch: stopped,
					effects: [],
				});
			assert.equal(checkDelay(stopped, 60 * MINUTE), null);
		}
	});

	it("throws when a check starts before it is due, while disconnected, or over another", () => {
		const checked = at(openWatch(true), started(0), finished(0, true));
		assert.throws(() => at(checked, started(MINUTE)), /before it was due/u);
		assert.throws(() => at(openWatch(false), started(0)), /before it was due/u);
		assert.throws(
			() => at(openWatch(true), started(0), started(0)),
			/before it was due/u,
		);
	});

	it("throws when a check finishes without starting", () => {
		assert.throws(
			() => at(openWatch(true), finished(0, true)),
			/finished without starting/u,
		);
	});

	it("throws a RangeError for jitter outside [0, 1)", () => {
		const running = at(openWatch(true), started(0));
		for (const jitter of [-0.1, 1, Number.NaN])
			assert.throws(
				() =>
					reduceWatch(running, {
						type: "check-finished",
						reached: true,
						now: 0,
						jitter,
					}),
				{
					name: "RangeError",
					message: `Update check jitter must be in [0, 1), got ${jitter}`,
				},
			);
	});
});

describe("release metadata", () => {
	it("decodes the full SHA a /release.json body names", () => {
		assert.equal(parseRelease({ sha: B }), B);
		assert.equal(parseRelease({ sha: B, builtAt: "2026-12-13" }), B);
	});

	it("names what is wrong with a body that does not name a full lowercase hex SHA", () => {
		const invalid: [unknown, string][] = [
			[null, "must be a JSON object, got null"],
			[[], "must be a JSON object, got []"],
			["b".repeat(40), `must be a JSON object, got "${"b".repeat(40)}"`],
			[42, "must be a JSON object, got 42"],
			[{}, "has no sha field"],
			[{ release: B }, "has no sha field"],
			[{ sha: 42 }, "sha must be 40 lowercase hex digits, got 42"],
			[{ sha: null }, "sha must be 40 lowercase hex digits, got null"],
			...[
				"b".repeat(39),
				"b".repeat(41),
				"B".repeat(40),
				"g".repeat(40),
				` ${B}`,
			].map((sha): [unknown, string] => [
				{ sha },
				`sha must be 40 lowercase hex digits, got ${JSON.stringify(sha)}`,
			]),
		];
		for (const [body, problem] of invalid)
			assert.throws(
				() => parseRelease(body),
				{
					name: "ReleaseMetadataError",
					message: `Release metadata ${problem}`,
				},
				JSON.stringify(body),
			);
	});
});

function jsonResponse(
	body: unknown,
	overrides: Partial<ReleaseResponse> = {},
): ReleaseResponse {
	return {
		ok: true,
		status: 200,
		redirected: false,
		url: RELEASE_URL,
		headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
		json: () => Promise.resolve(body),
		...overrides,
	};
}

function serve(respond: () => ReleaseResponse) {
	const requests: { url: string; init: RequestInit }[] = [];
	const fetch: ReleaseFetch = (url, init) => {
		requests.push({ url: url.href, init });
		return Promise.resolve(respond());
	};
	return { fetch, requests };
}

/** The signal of a caller that has no reason to abort. */
const unaborted = new AbortController().signal;

/** Settles only when the request aborts, rejecting with its reason as fetch does. */
function untilRequestAborts(init: RequestInit): Promise<never> {
	const { signal } = init;
	if (!signal) throw new Error("A release read must be abortable");
	return new Promise((_resolve, reject) => {
		const abort = () => {
			reject(signal.reason);
		};
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
	});
}

/** A server whose response headers never arrive. */
const silentServer: ReleaseFetch = (_url, init) => untilRequestAborts(init);

/** A server that sends JSON headers at once, then stalls the body. */
const stalledBody: ReleaseFetch = (_url, init) =>
	Promise.resolve(jsonResponse(null, { json: () => untilRequestAborts(init) }));

function track<T>(promise: Promise<T>) {
	const state: { settled: boolean; error?: unknown; value?: T } = {
		settled: false,
	};
	promise.then(
		(value) => {
			Object.assign(state, { settled: true, value });
		},
		(error: unknown) => {
			Object.assign(state, { settled: true, error });
		},
	);
	return state;
}

describe("release reads", () => {
	it("reads the deployed SHA from same-origin /release.json without caches", async () => {
		const time = createFakeTime();
		const server = serve(() => jsonResponse({ sha: B }));
		assert.equal(
			await readRelease(
				{ fetch: server.fetch, origin: ORIGIN, timers: time },
				unaborted,
			),
			B,
		);
		assert.deepEqual(
			server.requests.map(({ url, init }) => ({
				url,
				cache: init.cache,
				credentials: init.credentials,
			})),
			[{ url: RELEASE_URL, cache: "no-store", credentials: "same-origin" }],
		);
		assert.equal(time.pending, 0, "the timeout is cleared");
	});

	it("names the check a response fails unless an unredirected same-origin JSON response answers", async () => {
		const unavailable: [Partial<ReleaseResponse>, string][] = [
			[{ ok: false, status: 503 }, "request failed with HTTP 503"],
			[{ ok: false, status: 404 }, "request failed with HTTP 404"],
			[{ redirected: true }, "request was redirected"],
			[
				{ url: "https://cdn.example.com/release.json" },
				`must come from ${ORIGIN}, got https://cdn.example.com`,
			],
			[
				{ url: "https://www.jsolly.com.evil.example/" },
				`must come from ${ORIGIN}, got https://www.jsolly.com.evil.example`,
			],
			[{ url: "" }, `must come from ${ORIGIN}, got ""`],
			[
				{ url: "http://[release.json" },
				`must come from ${ORIGIN}, got "http://[release.json"`,
			],
			[
				{ headers: new Headers({ "content-type": "text/html" }) },
				'must be application/json, got "text/html"',
			],
			[
				{ headers: new Headers({ "content-type": "application/jsonp" }) },
				'must be application/json, got "application/jsonp"',
			],
			[
				{ headers: new Headers() },
				"must be application/json, got no content type",
			],
		];
		await Promise.all(
			unavailable.map(([overrides, problem]) =>
				assert.rejects(
					readRelease(
						{
							fetch: serve(() => jsonResponse({ sha: B }, overrides)).fetch,
							origin: ORIGIN,
							timers: createFakeTime(),
						},
						unaborted,
					),
					{
						name: "ReleaseMetadataError",
						message: `Release metadata ${problem}`,
					},
					problem,
				),
			),
		);
	});

	it("rejects a body that does not name a release, saying why", async () => {
		await assert.rejects(
			readRelease(
				{
					fetch: serve(() => jsonResponse({ sha: "b".repeat(39) })).fetch,
					origin: ORIGIN,
					timers: createFakeTime(),
				},
				unaborted,
			),
			{
				name: "ReleaseMetadataError",
				message: `Release metadata sha must be 40 lowercase hex digits, got "${"b".repeat(39)}"`,
			},
		);
	});

	it("gives up after eight seconds without response headers, aborting the request", async () => {
		const time = createFakeTime();
		const signals: AbortSignal[] = [];
		const read = track(
			readRelease(
				{
					fetch: (url, init) => {
						if (init.signal) signals.push(init.signal);
						return silentServer(url, init);
					},
					origin: ORIGIN,
					timers: time,
				},
				unaborted,
			),
		);
		await time.advance(7_999);
		assert.equal(read.settled, false);
		assert.equal(signals[0]?.aborted, false);
		await time.advance(1);
		assert.equal(signals[0]?.aborted, true);
		assert.ok(read.error instanceof DOMException);
		assert.equal(read.error.name, "TimeoutError");
	});

	it("gives up after eight seconds when the body stalls behind its headers", async () => {
		const time = createFakeTime();
		const read = track(
			readRelease(
				{ fetch: stalledBody, origin: ORIGIN, timers: time },
				unaborted,
			),
		);
		await time.advance(7_999);
		assert.equal(read.settled, false);
		await time.advance(1);
		assert.ok(read.error instanceof DOMException);
		assert.equal(read.error.name, "TimeoutError");
		assert.equal(time.pending, 0);
	});

	it("aborts with its caller", async () => {
		const time = createFakeTime();
		const caller = new AbortController();
		const read = readRelease(
			{ fetch: silentServer, origin: ORIGIN, timers: time },
			caller.signal,
		);
		const reason = new Error("Tab hidden");
		caller.abort(reason);
		await assert.rejects(read, reason);
		assert.equal(time.pending, 0);
	});

	it("sends no request for a caller that has already aborted", async () => {
		const time = createFakeTime();
		const server = serve(() => jsonResponse({ sha: B }));
		const reason = new Error("Tab hidden");
		await assert.rejects(
			readRelease(
				{ fetch: server.fetch, origin: ORIGIN, timers: time },
				AbortSignal.abort(reason),
			),
			reason,
		);
		assert.deepEqual(server.requests, []);
		assert.equal(time.pending, 0);
	});
});

describe("error details for diagnostics", () => {
	it("records a release metadata error's reason, and only the name of any other error", () => {
		assert.deepEqual(
			errorDetails(
				new ReleaseMetadataError(
					"Release metadata request failed with HTTP 503",
				),
			),
			["ReleaseMetadataError", "Release metadata request failed with HTTP 503"],
		);
		assert.deepEqual(
			errorDetails(
				new TypeError("Failed to fetch https://www.jsolly.com/?q=private"),
			),
			["TypeError"],
		);
		assert.deepEqual(errorDetails("a thrown string"), ["Unknown error"]);
	});
});

describe("update attempts across a reload", () => {
	function attemptPorts(session: KeyValueStore) {
		const diagnostics = recordDiagnostics();
		let reloads = 0;
		return {
			diagnostics,
			get reloads() {
				return reloads;
			},
			ports: {
				session,
				diagnostics: diagnostics.port,
				reload: () => {
					reloads += 1;
				},
			},
		};
	}

	it("offers a manual retry when the reload still receives the old release", () => {
		const tab = attemptPorts(memoryStore().store);
		reloadForUpdate("site", A, B, tab.ports);
		assert.equal(tab.reloads, 1);
		assert.equal(staleUpdateAttempt("site", A, tab.ports), B);
		assert.equal(
			staleUpdateAttempt("site", A, tab.ports),
			B,
			"the retry notice persists until a reload succeeds",
		);
		assert.deepEqual(tab.diagnostics.errors, []);
	});

	it("forgets the attempt once the tab loads the target or another release", () => {
		for (const loaded of [B, C]) {
			const tab = attemptPorts(memoryStore().store);
			reloadForUpdate("site", A, B, tab.ports);
			assert.equal(staleUpdateAttempt("site", loaded, tab.ports), null);
			assert.equal(staleUpdateAttempt("site", A, tab.ports), null);
		}
	});

	it("keeps the site and recipe lanes apart", () => {
		const tab = attemptPorts(memoryStore().store);
		reloadForUpdate("recipes", A, B, tab.ports);
		assert.equal(staleUpdateAttempt("site", A, tab.ports), null);
		assert.equal(staleUpdateAttempt("recipes", A, tab.ports), B);
	});

	it("discards and reports a record it cannot read", () => {
		for (const stored of [
			"{not json",
			"null",
			JSON.stringify({ from: A }),
			JSON.stringify({ from: A, target: "b" }),
		]) {
			const { entries, store } = memoryStore();
			entries.set("website-update-site", stored);
			const tab = attemptPorts(store);
			assert.equal(staleUpdateAttempt("site", A, tab.ports), null, stored);
			assert.equal(entries.size, 0, stored);
			assert.deepEqual(tab.diagnostics.errors, [
				["Discarded an invalid update attempt record."],
			]);
		}
	});

	it("still reloads, and reports, when session storage is blocked", () => {
		const tab = attemptPorts(blockedStore);
		assert.equal(staleUpdateAttempt("site", A, tab.ports), null);
		reloadForUpdate("site", A, B, tab.ports);
		assert.equal(tab.reloads, 1);
		assert.deepEqual(tab.diagnostics.errors, [
			[
				"Could not read update attempt state from sessionStorage.",
				"SecurityError",
			],
			[
				"Could not persist update attempt state to sessionStorage.",
				"SecurityError",
			],
		]);
	});
});

describe("confirming a reload that would discard work", () => {
	const DISCARD_PROMPT =
		"Reload this tab and discard unsaved cooking checks or form changes? Saved recipe preferences will be kept.";

	function page(body: string, answer = false) {
		const { document } = new JSDOM(`<body>${body}</body>`).window;
		const prompts: string[] = [];
		const confirm = (message: string) => {
			prompts.push(message);
			return answer;
		};
		return {
			document,
			prompts,
			confirm: () => confirmUpdateReload({ document, confirm }),
		};
	}

	it("reloads a clean page without asking", () => {
		const clean = page(
			[
				'<form><input name="q" value="keto">',
				"<textarea>notes</textarea></form>",
				'<ul><li class="trn-ingredient">Eggs</li></ul>',
			].join(""),
		);
		assert.equal(clean.confirm(), true);
		assert.deepEqual(clean.prompts, []);
	});

	it("asks before discarding an edited form field, and honours the answer", () => {
		for (const answer of [true, false]) {
			const edited = page(
				'<form><input name="q" value="keto"><textarea></textarea></form>',
				answer,
			);
			const textarea = edited.document.querySelector("textarea");
			assert.ok(textarea);
			textarea.value = "unsaved";
			assert.equal(edited.confirm(), answer);
			assert.deepEqual(edited.prompts, [DISCARD_PROMPT]);
		}
	});

	it("asks before discarding checked cooking ingredients", () => {
		for (const ingredient of ["trn-ingredient", "mobile-ingredient"]) {
			const cooking = page(
				`<ul><li class="${ingredient} checked">Eggs</li></ul>`,
			);
			assert.equal(cooking.confirm(), false);
			assert.deepEqual(cooking.prompts, [DISCARD_PROMPT]);
		}
	});

	it("ignores fields a visitor cannot have edited or that hold no typed work", () => {
		const fields = page(
			[
				"<form>",
				'<input name="a" value="x" disabled>',
				'<input name="b" value="x" readonly>',
				...["hidden", "checkbox", "radio", "submit", "button"].map(
					(type) => `<input type="${type}" value="x">`,
				),
				'<input name="c" value="x">',
				"</form>",
				'<input name="outside" value="x">',
			].join(""),
		);
		for (const input of fields.document.querySelectorAll("input"))
			input.value = "changed";
		const restored = [...fields.document.querySelectorAll("input")].find(
			(input) => input.name === "c",
		);
		assert.ok(restored);
		restored.value = "x";
		assert.equal(fields.confirm(), true);
		assert.deepEqual(fields.prompts, []);
	});
});

describe("browser page lifecycle", () => {
	it("maps window and document events to page signals until its signal aborts", () => {
		const { window } = new JSDOM("", { pretendToBeVisual: true });
		const lifecycle = browserPageLifecycle(window);
		assert.equal(lifecycle.connected(), true);
		assert.equal(lifecycle.online(), true);
		const signals: PageSignal[] = [];
		const subscription = new AbortController();
		lifecycle.subscribe((signal) => signals.push(signal), subscription.signal);
		const dispatchAll = () => {
			for (const type of ["focus", "online", "offline"])
				window.dispatchEvent(new window.Event(type));
			window.document.dispatchEvent(new window.Event("visibilitychange"));
			window.dispatchEvent(
				new window.PageTransitionEvent("pagehide", { persisted: true }),
			);
			window.dispatchEvent(new window.PageTransitionEvent("pagehide"));
			window.dispatchEvent(new window.PageTransitionEvent("pageshow"));
		};
		dispatchAll();
		assert.deepEqual(signals, [
			{ type: "resume" },
			{ type: "resume" },
			{ type: "resume" },
			{ type: "resume" },
			{ type: "hide", persisted: true },
			{ type: "hide", persisted: false },
			{ type: "show" },
		]);
		subscription.abort();
		dispatchAll();
		assert.equal(signals.length, 7);
	});
});
