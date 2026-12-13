// The connected update watch as a pure state machine: when a visible, online
// tab next checks for a new website release, and how page events and check
// results move that time. `watchConnectedUpdates` (website-update.ts) feeds it
// events and carries out what it plans with real timers and requests.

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

export interface UpdateWatch {
	readonly phase: WatchPhase;
	/** The tab is visible and online. */
	readonly connected: boolean;
	/** A check has started and not yet finished. */
	readonly checking: boolean;
	readonly schedule: UpdateSchedule;
}

/** How a check ended. An aborted check (the tab hid, went offline or unloaded) is neither. */
export type CheckOutcome = "success" | "failure" | "aborted";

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
			readonly outcome: CheckOutcome;
			readonly now: number;
			/** In [0, 1); spreads the next delay over ±10%. */
			readonly jitter: number;
	  };

/** A new document's watch, due to check at once. */
export function openWatch(connected: boolean): UpdateWatch {
	return {
		phase: "running",
		connected,
		checking: false,
		schedule: {
			failures: 0,
			lastAttempt: Number.NEGATIVE_INFINITY,
			nextAttempt: 0,
		},
	};
}

/** Whether a check may start or keep running: an in-flight check that loses this is aborted. */
export const mayCheck = (watch: UpdateWatch): boolean =>
	watch.phase === "running" && watch.connected;

/**
 * Milliseconds from `now` until the next check should start, or `null` while
 * none may: the page is suspended, stopped or disconnected, or a check is
 * already in flight (its `check-finished` plans the next), so checks never
 * overlap.
 */
export function checkDelay(watch: UpdateWatch, now: number): number | null {
	if (!mayCheck(watch) || watch.checking) return null;
	return Math.max(0, watch.schedule.nextAttempt - now);
}

/**
 * Applies one event. A stopped watch ignores every event; starting a check
 * that is not due, or finishing one that never started, throws.
 */
export function reduceWatch(
	watch: UpdateWatch,
	event: WatchEvent,
): UpdateWatch {
	if (watch.phase === "stopped") return watch;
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
				checking: true,
				schedule: { ...watch.schedule, lastAttempt: event.now },
			};
		case "check-finished":
			if (!watch.checking)
				throw new Error("An update check finished without starting");
			return {
				...watch,
				checking: false,
				schedule: finishAttempt(
					watch.schedule,
					event.outcome,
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
 * after the latest one. A failing schedule keeps its backoff, so reconnect
 * storms cannot hammer the server.
 */
function foreground(watch: UpdateWatch): UpdateWatch {
	const { schedule } = watch;
	if (schedule.failures > 0) return watch;
	const nextAttempt = Math.min(
		schedule.nextAttempt,
		schedule.lastAttempt + FOREGROUND_COALESCE_MS,
	);
	return { ...watch, schedule: { ...schedule, nextAttempt } };
}
