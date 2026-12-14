// The recipe app's status as plain state: what its service worker has done,
// which release an update would bring, and what the visitor chose. Pure; the
// controller in recipe-pwa-controller.ts feeds it what the browser reports
// and applies `recipePwaView` to the page.
import type { ReleaseId } from "../../lib/release-id.js";

/** Why the status shows a retry message instead of the plain announcement. */
type RecipePwaProblem = "stale-shell" | "target-changed" | "apply-failed";

export interface RecipePwaState {
	readonly loaded: ReleaseId;
	/** The browser reports a network connection. */
	readonly online: boolean;
	/** An activated worker serves the recipe scope, so opened recipes can be saved. */
	readonly active: boolean;
	/** The latest worker download or registration failed. */
	readonly failed: boolean;
	/** The latest update check failed; saved recipes are unaffected. */
	readonly checkFailed: boolean;
	/** The release an update would bring, once a check or a failed reload found one. */
	readonly available: ReleaseId | null;
	/** `available` is a worker waiting in this browser, not one another tab activated. */
	readonly waiting: boolean;
	/** The release whose actions the visitor collapsed with Later. */
	readonly dismissed: ReleaseId | null;
	/** An Update and reload request is in flight. */
	readonly applying: boolean;
	readonly problem: RecipePwaProblem | null;
}

/** An update a check found: the release a worker serves, and whether it is waiting. */
export interface FoundUpdate {
	readonly release: ReleaseId;
	readonly waiting: boolean;
}

/** What the visitor sees. */
export interface RecipePwaView {
	/** The whole status aside, which stays out of the way while all is well online. */
	readonly hidden: boolean;
	readonly message: string;
	/** The available release; a new target re-announces the status. */
	readonly target: ReleaseId | null;
	readonly actionHidden: boolean;
	readonly reopenHidden: boolean;
	readonly busy: boolean;
}

/** What Update and reload does once it has read the release its worker serves. */
export type ApplyDecision =
	| { readonly kind: "activate"; readonly target: ReleaseId }
	| { readonly kind: "stay"; readonly state: RecipePwaState };

const PROBLEMS: Readonly<Record<RecipePwaProblem, string>> = {
	"stale-shell":
		"This tab still has an older version. Try Update and reload again.",
	"target-changed":
		"A different recipe update is now available. Choose Update and reload again when ready.",
	"apply-failed":
		"The recipe update could not be applied. Try Update and reload again.",
};

/**
 * The status of a freshly loaded tab. `staleTarget` is the release a previous
 * reload of this tab tried and failed to reach.
 */
export function initialRecipePwa(
	loaded: ReleaseId,
	staleTarget: ReleaseId | null,
	online: boolean,
): RecipePwaState {
	return {
		loaded,
		online,
		active: false,
		failed: false,
		checkFailed: false,
		available: staleTarget,
		waiting: false,
		dismissed: null,
		applying: false,
		problem: staleTarget === null ? null : "stale-shell",
	};
}

/** The browser went online or offline. */
export function connectivityChanged(
	state: RecipePwaState,
	online: boolean,
): RecipePwaState {
	return { ...state, online };
}

/** The registration's active worker did or did not reach `activated`. */
export function activationChanged(
	state: RecipePwaState,
	active: boolean,
): RecipePwaState {
	return { ...state, active };
}

/** A worker started downloading; earlier failures no longer describe it. */
export function downloadStarted(state: RecipePwaState): RecipePwaState {
	return { ...state, failed: false, checkFailed: false };
}

/** A worker download, or the registration itself, failed. */
export function downloadFailed(state: RecipePwaState): RecipePwaState {
	return { ...state, failed: true };
}

/** An update check could not reach the server or verify a worker. */
export function checkFailed(state: RecipePwaState): RecipePwaState {
	return { ...state, checkFailed: true };
}

/**
 * A check verified the workers: `found` is the update they offer, or null when
 * they serve the loaded release. A newly found release replaces any retry
 * message, and with nothing to update there is nothing to retry.
 */
export function updateObserved(
	state: RecipePwaState,
	found: FoundUpdate | null,
	active: boolean,
): RecipePwaState {
	const problem =
		found === null || found.release !== state.available ? null : state.problem;
	return {
		...state,
		active,
		checkFailed: false,
		available: found?.release ?? null,
		waiting: found?.waiting ?? false,
		problem,
	};
}

/** Later: fold away the actions for the available release only. */
export function dismiss(state: RecipePwaState): RecipePwaState {
	return { ...state, dismissed: state.available };
}

/** Show update: reopen the actions. */
export function reopen(state: RecipePwaState): RecipePwaState {
	return { ...state, dismissed: null };
}

export function beginApply(state: RecipePwaState): RecipePwaState {
	return { ...state, applying: true, problem: null };
}

/**
 * The update a worker this page verified offers, if any. A waiting worker
 * offers its release unless that is the loaded one and nothing controls the
 * page; the controller offers its release only when another tab activated it.
 */
export function offeredUpdate(
	loaded: ReleaseId,
	worker: FoundUpdate,
	controlled: boolean,
): FoundUpdate | null {
	const offers = worker.release !== loaded || (worker.waiting && controlled);
	return offers ? worker : null;
}

/**
 * Update and reload verified what its worker offers now, `found`: proceed
 * only with the release the visitor was offered. Any other offer needs a
 * second choice. No offer needs none, so it clears every outstanding problem
 * and the status returns to what the workers serve.
 */
export function decideApply(
	state: RecipePwaState,
	found: FoundUpdate | null,
): ApplyDecision {
	if (found !== null && found.release === state.available)
		return { kind: "activate", target: found.release };
	return {
		kind: "stay",
		state: {
			...state,
			available: found?.release ?? null,
			waiting: found?.waiting ?? false,
			problem: found === null ? null : "target-changed",
		},
	};
}

/** Update and reload could not activate the offered release. */
export function failApply(state: RecipePwaState): RecipePwaState {
	return { ...state, problem: "apply-failed" };
}

/** Ends an Update and reload request, whatever its outcome. */
export function endApply(state: RecipePwaState): RecipePwaState {
	return { ...state, applying: false };
}

function message(state: RecipePwaState, instructions: string): string {
	if (state.applying) return "Applying recipe update…";
	if (state.problem !== null) return PROBLEMS[state.problem];
	if (state.available !== null) {
		if (state.checkFailed)
			return "Could not verify the recipe update. Saved recipes remain available. Try Update and reload again.";
		return state.waiting
			? "Update available. The updated app is ready. Your saved recipes stay available."
			: "Recipes were updated in another tab. Reload when you are ready.";
	}
	if (!state.active)
		return state.failed
			? `Recipes could not be saved offline. Reconnect and reload to try again. ${instructions}`
			: instructions;
	const offline = state.online ? "" : "You are offline. ";
	if (state.failed)
		return `${offline}Update download failed. Previously saved recipes remain available offline. Reconnect and reload to retry the update.`;
	if (state.checkFailed)
		return `${offline}Could not check for recipe updates. Saved recipes remain available. Reconnect and try again.`;
	return state.online
		? `Opened recipes can be saved for offline use. ${instructions}`
		: `${offline}Open Saved recipes to find recipes available on this device. External links need a connection.`;
}

/**
 * What the status shows for `state`. `instructions` is the install guidance
 * the page renders before the app starts.
 */
export function recipePwaView(
	state: RecipePwaState,
	instructions: string,
): RecipePwaView {
	const offered = state.available !== null;
	const collapsed = offered && state.dismissed === state.available;
	return {
		hidden:
			state.online &&
			!offered &&
			state.problem === null &&
			!state.failed &&
			!state.checkFailed,
		message: message(state, instructions),
		target: state.available,
		actionHidden: !offered || collapsed,
		reopenHidden: !offered || !collapsed,
		busy: state.applying,
	};
}
