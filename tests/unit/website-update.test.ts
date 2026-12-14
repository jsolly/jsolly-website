import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { describe, it } from "vitest";
import type { KeyValueStore } from "../../src/lib/ports.ts";
import {
	openWatch,
	reduceWatch,
	type WatchEffect,
	type WatchEvent,
	type WatchStep,
} from "../../src/lib/update-watch.ts";
import {
	browserPageLifecycle,
	confirmUpdateReload,
	errorDetails,
	type PageLifecycle,
	type PageSignal,
	parseRelease,
	type ReleaseFetch,
	ReleaseMetadataError,
	type ReleaseResponse,
	readRelease,
	reloadForUpdate,
	staleUpdateAttempt,
	watchConnectedUpdates,
} from "../../src/lib/website-update.ts";
import {
	blockedStore,
	createFakeTime,
	type FakeTime,
	memoryStore,
	recordingLog,
} from "../support/fake-ports.ts";
import { releaseId } from "../support/release-id.ts";

// docs/development.md "Website updates": checks at startup, on foreground and
// reconnect events coalesced to one minute, and every five minutes with
// jitter; failures back off up to thirty minutes; eight-second release reads
// with a 4 KiB body limit.
const MINUTE = 60_000;
const BODY_LIMIT = 4_096;
// Jitter spreads each delay over ±10%: 0 is the earliest (-10%), ON_TIME
// lands exactly on the documented delay.
const EARLIEST = 0;
const ON_TIME = 0.5;
const ORIGIN = "https://www.jsolly.com";
const RELEASE_URL = `${ORIGIN}/release.json`;

const A = releaseId("a".repeat(40));
const B = releaseId("b".repeat(40));
const C = releaseId("c".repeat(40));

/** A page whose visibility and connectivity a test sets, and can break. */
interface FakePage {
	readonly port: PageLifecycle;
	/** From now on, reading the page's state throws `error`. */
	breakWith(error: Error): void;
	focus(): void;
	setVisible(visible: boolean): void;
	setOnline(online: boolean): void;
	hide(persisted: boolean): void;
	show(): void;
}

function fakePage(): FakePage {
	const listeners = new Set<(signal: PageSignal) => void>();
	let visible = true;
	let online = true;
	let broken: Error | null = null;
	const emit = (signal: PageSignal) => {
		for (const listener of [...listeners]) listener(signal);
	};
	const port: PageLifecycle = {
		connected() {
			if (broken !== null) throw broken;
			return visible && online;
		},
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
		breakWith(error) {
			broken = error;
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
 * How one check goes:
 * - `reached`: it reaches the release server and resolves `true`;
 * - `unreached`: it cannot, reports that itself and resolves `false`;
 * - `hangs`: its request hangs until the watch aborts it, then it resolves `false`;
 * - `abandons`: its request hangs until the watch aborts it, then it rejects
 *   with the abort reason, as fetch does;
 * - a promise: it settles when the test settles the promise;
 * - an error: the check itself is broken and rejects with it.
 */
type Answer =
	| "reached"
	| "unreached"
	| "hangs"
	| "abandons"
	| Promise<boolean>
	| Error;

function settleCheck(scripted: Answer, signal: AbortSignal): Promise<boolean> {
	if (scripted instanceof Error) return Promise.reject(scripted);
	if (scripted instanceof Promise) return scripted;
	switch (scripted) {
		case "reached":
			return Promise.resolve(true);
		case "unreached":
			return Promise.resolve(false);
		case "hangs":
			return new Promise((resolve) => {
				signal.addEventListener("abort", () => resolve(false), { once: true });
			});
		case "abandons":
			return new Promise((_, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			});
		default:
			throw new TypeError(
				`Unknown answer: ${String(scripted satisfies never)}`,
			);
	}
}

/**
 * Starts a watch on a fake page and clock whose checks take the answers of
 * `script` in turn, the last answering every check after it, and whose random
 * port always returns `jitter`. `checks` holds when each check started, and
 * `aborted` when each check the watch aborted had started.
 */
function startWatch(
	script: readonly Answer[],
	jitter: number,
): {
	readonly time: FakeTime;
	readonly page: FakePage;
	readonly faults: readonly unknown[];
	readonly checks: readonly number[];
	readonly aborted: readonly number[];
	readonly stop: () => void;
} {
	const time = createFakeTime();
	const page = fakePage();
	const faults: unknown[] = [];
	const checks: number[] = [];
	const aborted: number[] = [];
	const answers = [...script];
	let current: Answer | undefined;
	const stop = watchConnectedUpdates(
		(signal) => {
			current = answers.shift() ?? current;
			if (current === undefined) throw new Error("The script has no answers");
			const started = time.now();
			checks.push(started);
			signal.addEventListener("abort", () => aborted.push(started), {
				once: true,
			});
			return settleCheck(current, signal);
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
	return { time, page, faults, checks, aborted, stop };
}

const unreachedTimes = (count: number): Answer[] =>
	Array.from({ length: count }, () => "unreached");

describe("connected update checks", () => {
	it("checks at startup and then every five minutes", async () => {
		const { time, checks } = startWatch(["reached"], ON_TIME);
		await time.advance(15 * MINUTE);
		assert.deepEqual(
			checks,
			[0, 5, 10, 15].map((m) => m * MINUTE),
		);
	});

	it("spreads the interval by up to ten percent either way", async () => {
		const early = startWatch(["reached"], EARLIEST);
		await early.time.advance(10 * MINUTE);
		assert.deepEqual(early.checks, [0, 4.5 * MINUTE, 9 * MINUTE]);

		const late = startWatch(["reached"], 0.75);
		await late.time.advance(11 * MINUTE);
		assert.deepEqual(late.checks, [0, 5.25 * MINUTE, 10.5 * MINUTE]);
	});

	it("backs failures off from two minutes to at most thirty, and a success restores the interval", async () => {
		const { time, checks, faults } = startWatch(
			[...unreachedTimes(7), "reached"],
			ON_TIME,
		);
		await time.advance(125 * MINUTE);
		assert.deepEqual(
			checks,
			[0, 2, 6, 14, 30, 60, 90, 120, 125].map((m) => m * MINUTE),
		);
		// A failed check reported its own failure: the watch raises no fault.
		assert.deepEqual(faults, []);
	});

	it("stops for good and raises the fault when a check rejects instead of resolving", async () => {
		const bug = new TypeError("Cannot read properties of undefined");
		const { time, page, checks, faults } = startWatch([bug], ON_TIME);
		await time.advance(0);
		assert.deepEqual(faults, [bug]);
		page.focus();
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
	});

	it("stops for good and raises the fault when a port breaks the schedule's invariants", async () => {
		const { time, page, checks, faults } = startWatch(["reached"], 1);
		await time.advance(0);
		assert.equal(faults.length, 1);
		assert.ok(faults[0] instanceof RangeError);
		assert.match(faults[0].message, /jitter must be in \[0, 1\), got 1/u);
		page.focus();
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
	});

	it("stops for good and raises the fault when the page port throws during a page event", async () => {
		const { time, page, checks, faults } = startWatch(["reached"], ON_TIME);
		await time.advance(0);
		const broken = new Error("Page state unavailable");
		page.breakWith(broken);
		// The fault reaches the watch's reporter, not the page's event dispatch.
		assert.doesNotThrow(() => page.focus());
		assert.deepEqual(faults, [broken]);
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
	});

	it("never overlaps checks: a check still in flight defers the next until it ends", async () => {
		const first = Promise.withResolvers<boolean>();
		const { time, page, checks } = startWatch(
			[first.promise, "reached"],
			ON_TIME,
		);
		await time.advance(0);
		page.focus();
		await time.advance(10 * MINUTE);
		assert.deepEqual(checks, [0]);
		first.resolve(true);
		await time.advance(5 * MINUTE);
		assert.deepEqual(checks, [0, 15 * MINUTE]);
	});

	it("coalesces foreground events to one check a minute after the last", async () => {
		const { time, page, checks } = startWatch(["reached"], ON_TIME);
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
		const { time, page, checks } = startWatch(["unreached"], ON_TIME);
		await time.advance(30_000);
		page.focus();
		await time.advance(90_000);
		assert.deepEqual(checks, [0, 2 * MINUTE]);
	});

	it("keeps no timer while hidden or offline, and checks on return", async () => {
		const { time, page, checks } = startWatch(["reached"], ON_TIME);
		await time.advance(0);
		page.setVisible(false);
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
		page.setVisible(true);
		await time.advance(0);
		assert.deepEqual(checks, [0, 60 * MINUTE]);

		page.setOnline(false);
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0, 60 * MINUTE]);
		page.setOnline(true);
		await time.advance(0);
		assert.deepEqual(checks, [0, 60 * MINUTE, 120 * MINUTE]);
	});

	it.each(["hangs", "abandons"] as const)(
		"aborts an in-flight check that %s when the tab hides, and counts it as neither success nor failure",
		async (answer) => {
			const { time, page, checks, aborted, faults } = startWatch(
				[answer, "reached"],
				ON_TIME,
			);
			await time.advance(10_000);
			page.setVisible(false);
			assert.deepEqual(aborted, [0]);
			await time.advance(20_000);

			page.setVisible(true);
			await time.advance(30_000);
			// Back a minute after the aborted check started (the foreground rule),
			// not after a two-minute failure backoff, and with no fault raised.
			assert.deepEqual(checks, [0, MINUTE]);
			assert.deepEqual(aborted, [0]);
			assert.deepEqual(faults, []);
		},
	);

	it("suspends in the back/forward cache and resumes on pageshow", async () => {
		const { time, page, checks } = startWatch(["reached"], ON_TIME);
		await time.advance(0);
		page.hide(true);
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
		page.show();
		await time.advance(0);
		assert.deepEqual(checks, [0, 60 * MINUTE]);
	});

	it("stops for good on unload, removing its listeners and aborting its check", async () => {
		const { time, page, checks, aborted, faults } = startWatch(
			["hangs", "reached"],
			ON_TIME,
		);
		await time.advance(0);
		page.hide(false);
		assert.deepEqual(aborted, [0]);
		// No page event can revive it.
		page.show();
		page.focus();
		page.setOnline(true);
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
		assert.deepEqual(faults, []);
	});

	it("stops when its owner calls the returned function", async () => {
		const { time, page, checks, stop } = startWatch(["reached"], ON_TIME);
		await time.advance(0);
		stop();
		page.show();
		page.focus();
		await time.advance(60 * MINUTE);
		assert.deepEqual(checks, [0]);
	});
});

describe("update watch state", () => {
	/** Applies each `[event, now]` in turn, returning the last step. */
	const play = (
		step: WatchStep,
		...events: readonly (readonly [WatchEvent, number])[]
	): WatchStep =>
		events.reduce(
			(current, [event, now]) => reduceWatch(current.watch, event, now),
			step,
		);
	const arm = (delay: number): WatchEffect => ({ type: "arm-timer", delay });
	const disarm: WatchEffect = { type: "disarm-timer" };
	const startCheck: WatchEffect = { type: "start-check" };
	const abortCheck: WatchEffect = { type: "abort-check" };
	const detach: WatchEffect = { type: "detach" };

	const due: WatchEvent = { type: "due" };
	const finished = (reached: boolean): WatchEvent => ({
		type: "check-finished",
		reached,
		jitter: ON_TIME,
	});
	/** The tab hid or went offline. */
	const hidden: WatchEvent = { type: "resume", connected: false };
	const resumed: WatchEvent = { type: "resume", connected: true };
	const shown: WatchEvent = { type: "show", connected: true };
	const cached: WatchEvent = { type: "hide", persisted: true };
	const unload: WatchEvent = { type: "hide", persisted: false };
	const stop: WatchEvent = { type: "stop" };

	const opened = openWatch(true, 0);
	const running = play(opened, [due, 0]);
	/** Checked successfully at 0, so its timer is armed for five minutes. */
	const checked = play(running, [finished(true), 0]);
	/** Failed at 0, so its timer is armed for two minutes. */
	const failed = play(running, [finished(false), 0]);

	it("arms its timer at once in a connected new document, and only once connected", () => {
		assert.deepEqual(opened.effects, [arm(0)]);
		const offline = openWatch(false, 0);
		assert.deepEqual(offline.effects, []);
		assert.deepEqual(play(offline, [resumed, MINUTE]).effects, [arm(0)]);
	});

	it("starts a check when its timer fires, and arms the next when the check ends", () => {
		assert.deepEqual(running.effects, [startCheck]);
		assert.deepEqual(checked.effects, [arm(5 * MINUTE)]);
		assert.deepEqual(failed.effects, [arm(2 * MINUTE)]);
	});

	it("doubles a failure backoff from two minutes and caps it at thirty", () => {
		let step = opened;
		let now = 0;
		const delays: number[] = [];
		while (delays.length < 7) {
			step = play(step, [due, now], [finished(false), now]);
			const [effect] = step.effects;
			assert.ok(effect?.type === "arm-timer");
			delays.push(effect.delay);
			now += effect.delay;
		}
		assert.deepEqual(
			delays,
			[2, 4, 8, 16, 30, 30, 30].map((m) => m * MINUTE),
		);
	});

	it("aborts a running check the moment the watch stops allowing it", () => {
		const expected: [WatchEvent, WatchEffect[]][] = [
			[hidden, [abortCheck]],
			[cached, [abortCheck]],
			[unload, [abortCheck, detach]],
			[stop, [abortCheck, detach]],
			[resumed, []],
		];
		for (const [event, effects] of expected)
			assert.deepEqual(play(running, [event, 0]).effects, effects, event.type);
	});

	it("disarms its timer when the tab hides, leaves or stops, and rearms it on return", () => {
		const expected: [WatchEvent, WatchEffect[]][] = [
			[hidden, [disarm]],
			[cached, [disarm]],
			[unload, [disarm, detach]],
			[stop, [disarm, detach]],
		];
		for (const [event, effects] of expected)
			assert.deepEqual(play(checked, [event, 0]).effects, effects, event.type);
		// Back two minutes later: the foreground rule makes the check due at once.
		assert.deepEqual(
			play(checked, [hidden, MINUTE], [resumed, 2 * MINUTE]).effects,
			[arm(0)],
		);
	});

	it("aborts a check only once, however often the tab hides while it settles", () => {
		const aborted = play(running, [hidden, 0]);
		const back = play(aborted, [shown, 0]);
		// The aborted check is still in flight, so no timer is armed either.
		assert.deepEqual(back.effects, []);
		assert.deepEqual(play(back, [hidden, 0]).effects, []);
	});

	it("counts an aborted check as neither success nor failure, even if the tab returns before it settles", () => {
		for (const reached of [true, false]) {
			const settled = play(
				failed,
				[due, 2 * MINUTE],
				[hidden, 2 * MINUTE],
				[shown, 2 * MINUTE],
				[finished(reached), 2 * MINUTE],
			);
			// The two-minute backoff stands: the abort neither reset nor extended it.
			assert.deepEqual(settled.effects, [arm(2 * MINUTE)]);
		}
	});

	it("brings the next check to a minute after the last on foreground, never later", () => {
		assert.deepEqual(play(checked, [resumed, 30_000]).effects, [
			disarm,
			arm(30_000),
		]);
		// Already due at once: the timer stands.
		assert.deepEqual(play(opened, [resumed, 0]).effects, []);
	});

	it("never shortens a failure backoff on foreground", () => {
		assert.deepEqual(play(failed, [resumed, 30_000]).effects, []);
		assert.deepEqual(play(failed, [shown, 30_000]).effects, []);
	});

	it("suspends in the back/forward cache and runs again when shown", () => {
		const suspended = play(opened, [cached, 0]);
		assert.deepEqual(suspended.effects, [disarm]);
		assert.deepEqual(play(suspended, [resumed, 0]).effects, []);
		assert.deepEqual(play(suspended, [shown, 0]).effects, [arm(0)]);
	});

	it("re-arms a timer that fires early because the clock moved back", () => {
		const early = play(checked, [due, 4 * MINUTE]);
		assert.deepEqual(early.effects, [arm(MINUTE)]);
		assert.deepEqual(play(early, [due, 5 * MINUTE]).effects, [startCheck]);
	});

	it("stays stopped, calling for nothing, whatever happens after an unload or a stop", () => {
		for (const ending of [unload, stop]) {
			const stopped = play(running, [ending, 0]).watch;
			const later: WatchEvent[] = [shown, resumed, due, finished(true), stop];
			for (const event of later)
				assert.deepEqual(reduceWatch(stopped, event, 60 * MINUTE), {
					watch: stopped,
					effects: [],
				});
		}
	});

	it("throws when its timer fires while disarmed", () => {
		for (const disarmed of [running, play(opened, [hidden, 0])])
			assert.throws(
				() => play(disarmed, [due, 0]),
				/timer fired while disarmed/u,
			);
	});

	it("throws when a check finishes without starting", () => {
		assert.throws(
			() => play(opened, [finished(true), 0]),
			/finished without starting/u,
		);
	});

	it("throws a RangeError for jitter outside [0, 1)", () => {
		for (const jitter of [-0.1, 1, Number.NaN])
			assert.throws(
				() =>
					play(running, [{ type: "check-finished", reached: true, jitter }, 0]),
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
			[{ sha: 42 }, "sha must be 40 hex digits in lower case, got 42"],
			[{ sha: null }, "sha must be 40 hex digits in lower case, got null"],
			...[
				"b".repeat(39),
				"b".repeat(41),
				"B".repeat(40),
				"g".repeat(40),
				` ${B}`,
			].map((sha): [unknown, string] => [
				{ sha },
				`sha must be 40 hex digits in lower case, got ${JSON.stringify(sha)}`,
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

/** A body the browser reads whole, as `Response.text()` does. */
const textOf =
	(text: string): ReleaseResponse["text"] =>
	() =>
		Promise.resolve(text);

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
		text: textOf(JSON.stringify(body)),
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

function requestSignal(init: RequestInit): AbortSignal {
	const { signal } = init;
	if (!signal) throw new Error("A release read must be abortable");
	return signal;
}

/** A server whose response headers never arrive: fetch rejects with the abort reason. */
const silentServer: ReleaseFetch = (_url, init) => {
	const signal = requestSignal(init);
	return new Promise((_resolve, reject) => {
		const abort = () => {
			reject(signal.reason);
		};
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
	});
};

/**
 * A server that sends JSON headers at once, then stalls the body until the
 * request aborts, when reading it rejects with the abort reason as fetch's does.
 */
const stalledBody: ReleaseFetch = (_url, init) => {
	const signal = requestSignal(init);
	const text = () =>
		new Promise<string>((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), {
				once: true,
			});
		});
	return Promise.resolve(jsonResponse(null, { text }));
};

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
			[{ text: textOf("<!doctype html>") }, "is not valid JSON"],
			[{ text: textOf("") }, "is not valid JSON"],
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
				message: `Release metadata sha must be 40 hex digits in lower case, got "${"b".repeat(39)}"`,
			},
		);
	});

	it("accepts a body of up to 4 KiB, declared or not", async () => {
		const json = JSON.stringify({ sha: B });
		const padded = json + " ".repeat(BODY_LIMIT - json.length);
		const declarations = [
			new Headers({ "content-type": "application/json" }),
			new Headers({
				"content-type": "application/json",
				"content-length": String(BODY_LIMIT),
			}),
		];
		const releases = await Promise.all(
			declarations.map((headers) =>
				readRelease(
					{
						fetch: serve(() =>
							jsonResponse(null, { headers, text: textOf(padded) }),
						).fetch,
						origin: ORIGIN,
						timers: createFakeTime(),
					},
					unaborted,
				),
			),
		);
		assert.deepEqual(releases, [B, B]);
	});

	it("rejects a declared length over 4 KiB without reading the body", async () => {
		const time = createFakeTime();
		const reads = { body: 0 };
		await assert.rejects(
			readRelease(
				{
					fetch: serve(() =>
						jsonResponse(null, {
							headers: new Headers({
								"content-type": "application/json",
								"content-length": String(BODY_LIMIT + 1),
							}),
							text: () => {
								reads.body += 1;
								return Promise.resolve(JSON.stringify({ sha: B }));
							},
						}),
					).fetch,
					origin: ORIGIN,
					timers: time,
				},
				unaborted,
			),
			{
				name: "ReleaseMetadataError",
				message: `Release metadata must be at most ${BODY_LIMIT} bytes`,
			},
		);
		assert.equal(reads.body, 0);
		assert.equal(time.pending, 0);
	});

	it("rejects a body over 4 KiB of UTF-8, whatever length it declared", async () => {
		const json = JSON.stringify({ sha: B });
		const bodies: [text: string, declared: string | null][] = [
			// One byte over, undeclared.
			[json + " ".repeat(BODY_LIMIT + 1 - json.length), null],
			// Under the limit in characters, over it in UTF-8 bytes.
			[JSON.stringify({ sha: B, note: "é".repeat(BODY_LIMIT / 2) }), null],
			// Declared within the limit, sent over it.
			[json + " ".repeat(2 * BODY_LIMIT), String(json.length)],
		];
		await Promise.all(
			bodies.map(([text, declared]) => {
				const headers = new Headers({ "content-type": "application/json" });
				if (declared !== null) headers.set("content-length", declared);
				return assert.rejects(
					readRelease(
						{
							fetch: serve(() =>
								jsonResponse(null, { headers, text: textOf(text) }),
							).fetch,
							origin: ORIGIN,
							timers: createFakeTime(),
						},
						unaborted,
					),
					{
						name: "ReleaseMetadataError",
						message: `Release metadata must be at most ${BODY_LIMIT} bytes`,
					},
					`${text.length} characters, declared ${declared}`,
				);
			}),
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

describe("error details for the log", () => {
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
		const { log, lines: logged } = recordingLog();
		let reloads = 0;
		return {
			logged,
			get reloads() {
				return reloads;
			},
			ports: {
				session,
				log,
				reload: () => {
					reloads += 1;
				},
			},
		};
	}

	it("offers a manual retry when the reload still receives the old release", () => {
		const tab = attemptPorts(memoryStore());
		reloadForUpdate("site", A, B, tab.ports);
		assert.equal(tab.reloads, 1);
		assert.equal(staleUpdateAttempt("site", A, tab.ports), B);
		assert.equal(
			staleUpdateAttempt("site", A, tab.ports),
			B,
			"the retry notice persists until a reload succeeds",
		);
		assert.deepEqual(tab.logged, []);
	});

	it("forgets the attempt once the tab loads the target or another release", () => {
		for (const loaded of [B, C]) {
			const tab = attemptPorts(memoryStore());
			reloadForUpdate("site", A, B, tab.ports);
			assert.equal(staleUpdateAttempt("site", loaded, tab.ports), null);
			assert.equal(staleUpdateAttempt("site", A, tab.ports), null);
		}
	});

	it("keeps the site and recipe lanes apart", () => {
		const tab = attemptPorts(memoryStore());
		reloadForUpdate("recipes", A, B, tab.ports);
		assert.equal(staleUpdateAttempt("site", A, tab.ports), null);
		assert.equal(staleUpdateAttempt("recipes", A, tab.ports), B);
	});

	it("reads the record an earlier release left in its documented format", () => {
		// docs/development.md "Website updates": the attempt record format and
		// keys are a cross-release contract.
		const tab = attemptPorts(
			memoryStore({
				"website-update-recipes": JSON.stringify({ from: A, target: B }),
			}),
		);
		assert.equal(staleUpdateAttempt("recipes", A, tab.ports), B);
		assert.equal(staleUpdateAttempt("site", A, tab.ports), null);
	});

	it("discards and reports a record it cannot read", () => {
		for (const stored of [
			"{not json",
			"null",
			JSON.stringify({ from: A }),
			JSON.stringify({ from: A, target: "b" }),
		]) {
			const tab = attemptPorts(memoryStore({ "website-update-site": stored }));
			assert.equal(staleUpdateAttempt("site", A, tab.ports), null, stored);
			// Discarded: a later read finds no record, and reports nothing more.
			assert.equal(staleUpdateAttempt("site", A, tab.ports), null, stored);
			assert.deepEqual(
				tab.logged,
				[["error", "Discarded an invalid update attempt record."]],
				stored,
			);
		}
	});

	it("still reloads, and reports, when session storage is blocked", () => {
		const tab = attemptPorts(blockedStore);
		assert.equal(staleUpdateAttempt("site", A, tab.ports), null);
		reloadForUpdate("site", A, B, tab.ports);
		assert.equal(tab.reloads, 1);
		assert.deepEqual(tab.logged, [
			[
				"error",
				"Could not read update attempt state from sessionStorage.",
				"SecurityError",
			],
			[
				"error",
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
