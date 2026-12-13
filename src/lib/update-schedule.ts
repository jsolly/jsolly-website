// When a connected, visible tab next checks for a new website release.
//
// Pure: every function takes the current time and returns the next schedule.
// `watchConnectedUpdates` (website-update.ts) owns the clock, timers and page
// lifecycle that drive it.

const MINUTE_MS = 60_000;
const INTERVAL_MS = 5 * MINUTE_MS;
const FOREGROUND_COALESCE_MS = MINUTE_MS;
const FIRST_RETRY_MS = MINUTE_MS;
const MAX_RETRY_MS = 30 * MINUTE_MS;
const MAX_RETRY_DOUBLINGS = 5;
const JITTER_SPAN = 0.2;

export interface UpdateSchedule {
	/** Consecutive checks that failed; any success resets it. */
	readonly failures: number;
	/** Epoch ms the latest check started. */
	readonly lastAttempt: number;
	/** Epoch ms before which no check may start. */
	readonly nextAttempt: number;
}

/** How a check ended. An aborted check (the tab hid, went offline or unloaded) is neither. */
export type CheckOutcome = "success" | "failure" | "aborted";

/** A new document checks at once. */
export const STARTUP_SCHEDULE: UpdateSchedule = {
	failures: 0,
	lastAttempt: Number.NEGATIVE_INFINITY,
	nextAttempt: 0,
};

export function startAttempt(
	schedule: UpdateSchedule,
	now: number,
): UpdateSchedule {
	return { ...schedule, lastAttempt: now };
}

/**
 * Schedules the check after one that ended at `now`: five minutes after a
 * success, or a backoff doubling from two minutes to at most thirty after
 * consecutive failures. `jitter` in [0, 1) spreads the delay over ±10%.
 */
export function finishAttempt(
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
			: Math.min(
					MAX_RETRY_MS,
					FIRST_RETRY_MS * 2 ** Math.min(failures, MAX_RETRY_DOUBLINGS),
				);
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
export function foreground(schedule: UpdateSchedule): UpdateSchedule {
	if (schedule.failures > 0) return schedule;
	return {
		...schedule,
		nextAttempt: Math.min(
			schedule.nextAttempt,
			schedule.lastAttempt + FOREGROUND_COALESCE_MS,
		),
	};
}

/** Milliseconds from `now` until the next check may start. */
export function delayUntilNext(schedule: UpdateSchedule, now: number): number {
	return Math.max(0, schedule.nextAttempt - now);
}
