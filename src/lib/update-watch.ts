// The connected update watch as a pure state machine: when a visible, online
// tab next checks for a new website release, how page events and check results
// move that time, and which effects the shell must carry out.
// `watchConnectedUpdates` (website-update.ts) feeds it events and interprets
// its effects with real timers, listeners and requests.

const MINUTE_MS = 60_000;
const INTERVAL_MS = 5 * MINUTE_MS;
const FOREGROUND_COALESCE_MS = MINUTE_MS;
const FIRST_RETRY_MS = 2 * MINUTE_MS;
const MAX_RETRY_MS = 30 * MINUTE_MS;
const JITTER_SPAN = 0.2;

interface UpdateSchedule {
	/** Consecutive checks that failed; any success resets it. */
	readonly failures: number;
	/** Epoch ms the latest check started. */
	readonly lastAttempt: number;
	/** Epoch ms before which no check may start. */
	readonly nextAttempt: number;
}

/**
 * `suspended` while the page sits in the back/forward cache; `stopped`, once
 * the page unloads or the owner stops the watch, is final.
 */
type WatchPhase = "running" | "suspended" | "stopped";

/**
 * The check in flight, if any. A `running` check becomes `aborted` the moment
 * the watch stops allowing checks, and stays so until it finishes.
 */
type CheckState = "idle" | "running" | "aborted";

export interface UpdateWatch {
	readonly phase: WatchPhase;
	/** The tab is visible and online. */
	readonly connected: boolean;
	readonly check: CheckState;
	readonly schedule: UpdateSchedule;
}

/** How a check ended. An aborted check (the tab hid, went offline or unloaded) is neither. */
type CheckOutcome = "success" | "failure" | "aborted";

export type WatchEvent =
	/** Focus, visibility or connectivity changed. */
	| { readonly type: "resume"; readonly connected: boolean }
	/** The page left: into the back/forward cache when `persisted`, else for good. */
	| { readonly type: "hide"; readonly persisted: boolean }
	/** The page was shown, including on return from the back/forward cache. */
	| { readonly type: "show"; readonly connected: boolean }
	/** The watch's owner stopped it. */
	| { readonly type: "stop" }
	| { readonly type: "check-started"; readonly now: number }
	| {
			readonly type: "check-finished";
			/** The check resolved that it reached the server. */
			readonly reached: boolean;
			readonly now: number;
			/** In [0, 1); spreads the next delay over ±10%. */
			readonly jitter: number;
	  };

export type WatchEffect =
	/** Abort the check in flight: the watch no longer allows it. */
	| "abort-check"
	/** Stop listening to the page: the watch has stopped for good. */
	| "detach";

/** The watch after one event, and the effects that event calls for, in order. */
export interface WatchStep {
	readonly watch: UpdateWatch;
	readonly effects: readonly WatchEffect[];
}

/** A new document's watch, due to check at once. */
export function openWatch(connected: boolean): UpdateWatch {
	return {
		phase: "running",
		connected,
		check: "idle",
		schedule: {
			failures: 0,
			lastAttempt: Number.NEGATIVE_INFINITY,
			nextAttempt: 0,
		},
	};
}

/** Whether a check may start or keep running. */
const mayCheck = (watch: UpdateWatch): boolean =>
	watch.phase === "running" && watch.connected;

/**
 * Milliseconds from `now` until the next check should start, or `null` while
 * none may: the page is suspended, stopped or disconnected, or a check is
 * still in flight (its `check-finished` plans the next), so checks never
 * overlap.
 */
export function checkDelay(watch: UpdateWatch, now: number): number | null {
	if (!mayCheck(watch) || watch.check !== "idle") return null;
	return Math.max(0, watch.schedule.nextAttempt - now);
}

/**
 * Applies one event. A stopped watch ignores every event and calls for
 * nothing. A running check the event disallows is aborted, and the event that
 * stops the watch detaches it from the page. Starting a check that is not
 * due, finishing one that never started, or jitter outside [0, 1) throws.
 */
export function reduceWatch(watch: UpdateWatch, event: WatchEvent): WatchStep {
	if (watch.phase === "stopped") return { watch, effects: [] };
	const next = transition(watch, event);
	const aborts = next.check === "running" && !mayCheck(next);
	const effects: WatchEffect[] = [];
	if (aborts) effects.push("abort-check");
	if (next.phase === "stopped") effects.push("detach");
	return { watch: aborts ? { ...next, check: "aborted" } : next, effects };
}

function transition(watch: UpdateWatch, event: WatchEvent): UpdateWatch {
	switch (event.type) {
		case "resume":
			return foreground({ ...watch, connected: event.connected });
		case "hide":
			return { ...watch, phase: event.persisted ? "suspended" : "stopped" };
		case "show":
			return foreground({
				...watch,
				phase: "running",
				connected: event.connected,
			});
		case "stop":
			return { ...watch, phase: "stopped" };
		case "check-started":
			if (checkDelay(watch, event.now) !== 0)
				throw new Error("An update check started before it was due");
			return {
				...watch,
				check: "running",
				schedule: { ...watch.schedule, lastAttempt: event.now },
			};
		case "check-finished":
			return {
				...watch,
				check: "idle",
				schedule: finishAttempt(
					watch.schedule,
					outcomeOf(watch.check, event.reached),
					event.now,
					event.jitter,
				),
			};
		default:
			throw new TypeError(
				`Unknown update watch event: ${JSON.stringify(event satisfies never)}`,
			);
	}
}

function outcomeOf(check: CheckState, reached: boolean): CheckOutcome {
	switch (check) {
		case "idle":
			throw new Error("An update check finished without starting");
		case "running":
			return reached ? "success" : "failure";
		case "aborted":
			return "aborted";
		default:
			throw new TypeError(
				`Unknown update check state: ${JSON.stringify(check satisfies never)}`,
			);
	}
}

/**
 * Schedules the check after one that ended at `now`: five minutes after a
 * success, or after consecutive failures a backoff that doubles from two
 * minutes and is capped at thirty. `jitter` spreads the delay over ±10%.
 */
function finishAttempt(
	schedule: UpdateSchedule,
	outcome: CheckOutcome,
	now: number,
	jitter: number,
): UpdateSchedule {
	if (!(jitter >= 0 && jitter < 1))
		throw new RangeError(
			`Update check jitter must be in [0, 1), got ${jitter}`,
		);
	const failures = nextFailures(schedule.failures, outcome);
	const delay =
		failures === 0
			? INTERVAL_MS
			: Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1));
	const spread = 1 - JITTER_SPAN / 2 + JITTER_SPAN * jitter;
	return { ...schedule, failures, nextAttempt: now + delay * spread };
}

function nextFailures(failures: number, outcome: CheckOutcome): number {
	switch (outcome) {
		case "success":
			return 0;
		case "failure":
			return failures + 1;
		case "aborted":
			return failures;
		default:
			throw new TypeError(
				`Unknown update check outcome: ${JSON.stringify(outcome satisfies never)}`,
			);
	}
}

/**
 * A foreground or reconnect event brings the next check forward to one minute
 * after the latest one, so a returning visitor sees a new release promptly.
 */
function foreground(watch: UpdateWatch): UpdateWatch {
	const { schedule } = watch;
	// Foregrounding never shortens a failure backoff: reconnect storms must not
	// hammer a server that is already failing.
	if (schedule.failures > 0) return watch;
	const nextAttempt = Math.min(
		schedule.nextAttempt,
		schedule.lastAttempt + FOREGROUND_COALESCE_MS,
	);
	return { ...watch, schedule: { ...schedule, nextAttempt } };
}
