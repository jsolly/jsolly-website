// The site update notice as plain state: what the tab loaded, which newer
// release it detected, and what the visitor chose. Pure; the controller in
// site-update-notice.ts applies `noticeView` to the DOM.
import type { ReleaseId } from "./website-update.js";

/** Why the notice shows a message other than the plain announcement. */
type NoticeProblem = "stale-shell" | "target-changed" | "check-failed";

export interface NoticeState {
	readonly loaded: ReleaseId;
	/** A deployed release other than `loaded`, once a check or a failed reload found one. */
	readonly detected: ReleaseId | null;
	/** The release whose actions the visitor collapsed with Later. */
	readonly dismissed: ReleaseId | null;
	/** An Update and reload request is in flight. */
	readonly applying: boolean;
	readonly problem: NoticeProblem | null;
}

/** What the visitor sees, derived from state and whether a recipe worker controls the page. */
export interface NoticeView {
	readonly hidden: boolean;
	readonly message: string;
	/** The detected release, or "" without one; a new target re-announces the status. */
	readonly target: string;
	readonly actionsHidden: boolean;
	readonly reopenHidden: boolean;
	readonly busy: boolean;
}

/** What an Update and reload request does once it has read the deployed release. */
export type ApplyDecision =
	| { readonly kind: "reload"; readonly target: ReleaseId }
	| { readonly kind: "stay"; readonly state: NoticeState };

const MESSAGES: Readonly<Record<NoticeProblem | "available", string>> = {
	available: "Update available. A new version of this website is ready.",
	"stale-shell":
		"This tab still has an older version. Try Update and reload again.",
	"target-changed":
		"A different update is now available. Choose Update and reload again when ready.",
	"check-failed":
		"Could not check the update. Reconnect and try Update and reload again.",
};

/**
 * The notice for a freshly loaded tab. `staleTarget` is the release a previous
 * reload of this tab tried and failed to reach.
 */
export function initialNotice(
	loaded: ReleaseId,
	staleTarget: ReleaseId | null,
): NoticeState {
	return {
		loaded,
		detected: staleTarget,
		dismissed: null,
		applying: false,
		problem: staleTarget === null ? null : "stale-shell",
	};
}

/** A scheduled check read `release`. */
export function observeRelease(
	state: NoticeState,
	release: ReleaseId,
): NoticeState {
	if (release === state.loaded)
		return { ...state, detected: null, problem: null };
	if (release === state.detected) return state;
	return { ...state, detected: release, problem: null };
}

/** Later: fold away the actions for the detected release only. */
export function dismiss(state: NoticeState): NoticeState {
	return { ...state, dismissed: state.detected };
}

/** Show update: reopen the actions. */
export function reopen(state: NoticeState): NoticeState {
	return { ...state, dismissed: null };
}

export function beginApply(state: NoticeState): NoticeState {
	return { ...state, applying: true };
}

/**
 * Update and reload read `current`: reload only into the release the visitor
 * was offered. A newer one needs a second choice; the loaded one needs none.
 */
export function decideApply(
	state: NoticeState,
	current: ReleaseId,
): ApplyDecision {
	const settled = { ...state, applying: false };
	if (current === state.loaded)
		return {
			kind: "stay",
			state: { ...settled, detected: null, problem: null },
		};
	if (current !== state.detected)
		return {
			kind: "stay",
			state: { ...settled, detected: current, problem: "target-changed" },
		};
	return { kind: "reload", target: current };
}

/** Update and reload could not read the deployed release. */
export function failApply(state: NoticeState): NoticeState {
	return { ...state, applying: false, problem: "check-failed" };
}

/** Ends an Update and reload request that changed nothing. */
export function endApply(state: NoticeState): NoticeState {
	return { ...state, applying: false };
}

export function noticeView(
	state: NoticeState,
	controlled: boolean,
): NoticeView {
	const collapsed = state.dismissed === state.detected;
	return {
		hidden: controlled || state.detected === null,
		message: MESSAGES[state.problem ?? "available"],
		target: state.detected ?? "",
		actionsHidden: collapsed,
		reopenHidden: !collapsed,
		busy: state.applying,
	};
}
