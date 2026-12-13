// The site update notice controller: wires the notice's buttons and the
// connected-update watch to the pure state in site-update-state.ts and renders
// it. Recipe pages controlled by the offline worker hide this notice; the
// recipe app announces its own updates.

import { isReleaseId, type ReleaseId } from "./release-id.js";
import {
	beginApply,
	decideApply,
	dismiss,
	endApply,
	failApply,
	initialNotice,
	type NoticeState,
	noticeView,
	observeRelease,
	reopen,
} from "./site-update-state.js";
import {
	confirmUpdateReload,
	errorDetails,
	readRelease,
	reloadForUpdate,
	staleUpdateAttempt,
	type UpdatePorts,
	watchConnectedUpdates,
} from "./website-update.js";

/** The notice's elements, as UpdateNotice.astro renders them. */
export interface SiteUpdateElements {
	/** Carries the loaded release in `data-release`. */
	readonly notice: HTMLElement;
	readonly status: HTMLElement;
	readonly details: HTMLElement;
	readonly reopen: HTMLElement;
	readonly update: HTMLButtonElement;
	readonly later: HTMLButtonElement;
	readonly show: HTMLButtonElement;
}

/** Whether a service worker controls the page, and when that changes. */
export interface WorkerControl {
	controlled(): boolean;
	subscribe(listener: () => void): () => void;
}

export interface SiteUpdatePorts extends UpdatePorts {
	readonly workers: WorkerControl;
}

function loadedRelease(notice: HTMLElement): ReleaseId {
	const release = notice.getAttribute("data-release");
	if (!isReleaseId(release))
		throw new Error(
			`Site update notice needs a full release SHA in data-release, got ${JSON.stringify(release)}`,
		);
	return release;
}

/** Starts the notice; the returned function stops checking and removes every listener. */
export function mountSiteUpdateNotice(
	elements: SiteUpdateElements,
	ports: SiteUpdatePorts,
): () => void {
	const { notice, status, details, update, later, show } = elements;
	const loaded = loadedRelease(notice);
	const controlled = () => ports.workers.controlled();
	let state: NoticeState = initialNotice(
		loaded,
		controlled() ? null : staleUpdateAttempt("site", loaded, ports),
	);
	// Each check or Update and reload request takes the next number; a scheduled
	// check that resolves after a newer one started is ignored.
	let sequence = 0;
	// Aborted on unmount: abandons an Update and reload still reading the release.
	const mounted = new AbortController();

	function render() {
		const view = noticeView(state, controlled());
		notice.hidden = view.hidden;
		if (
			status.textContent !== view.message ||
			status.getAttribute("data-target") !== view.target
		)
			status.textContent = view.message;
		status.setAttribute("data-target", view.target);
		details.hidden = view.actionsHidden;
		elements.reopen.hidden = view.reopenHidden;
		update.disabled = view.busy;
		later.disabled = view.busy;
	}

	async function check(signal: AbortSignal): Promise<boolean> {
		if (controlled() || state.applying) {
			render();
			return true;
		}
		sequence += 1;
		const observation = sequence;
		try {
			const release = await readRelease(ports, signal);
			if (
				!signal.aborted &&
				!controlled() &&
				!state.applying &&
				observation === sequence
			) {
				state = observeRelease(state, release);
				render();
			}
			return true;
		} catch (error) {
			if (!signal.aborted)
				ports.diagnostics.error(
					"Site update check failed.",
					...errorDetails(error),
				);
			return false;
		}
	}

	async function apply() {
		if (state.applying || controlled()) return;
		if (!confirmUpdateReload(ports)) {
			update.focus();
			return;
		}
		state = beginApply(state);
		sequence += 1;
		render();
		try {
			if (!ports.page.online()) throw new Error("Offline");
			const current = await readRelease(ports, mounted.signal);
			if (controlled()) {
				state = endApply(state);
			} else {
				const decision = decideApply(state, current);
				if (decision.kind === "reload") {
					reloadForUpdate("site", loaded, decision.target, ports);
					state = endApply(state);
				} else {
					state = decision.state;
				}
			}
		} catch (error) {
			if (mounted.signal.aborted) return;
			ports.diagnostics.error(
				"Site update reload check failed.",
				...errorDetails(error),
			);
			state = failApply(state);
		}
		render();
	}

	const onLater = () => {
		state = dismiss(state);
		render();
		show.focus();
	};
	const onShow = () => {
		state = reopen(state);
		render();
		update.focus();
	};
	const onUpdate = () => {
		apply().catch(ports.reportFault);
	};
	later.addEventListener("click", onLater);
	show.addEventListener("click", onShow);
	update.addEventListener("click", onUpdate);
	const stopWatching = watchConnectedUpdates(check, ports);
	const stopWorkers = ports.workers.subscribe(render);
	render();
	return () => {
		mounted.abort();
		stopWatching();
		stopWorkers();
		later.removeEventListener("click", onLater);
		show.removeEventListener("click", onShow);
		update.removeEventListener("click", onUpdate);
	};
}

/** The service worker control of a browser navigator; none where workers are unsupported. */
export function browserWorkerControl(navigator: Navigator): WorkerControl {
	if (!("serviceWorker" in navigator))
		return { controlled: () => false, subscribe: () => () => undefined };
	const container = navigator.serviceWorker;
	return {
		controlled: () => container.controller !== null,
		subscribe(listener) {
			container.addEventListener("controllerchange", listener);
			return () => container.removeEventListener("controllerchange", listener);
		},
	};
}
