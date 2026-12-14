// The site update notice, the page entry UpdateNotice.astro loads: wires the
// notice's buttons and the connected-update watch to the pure state in
// site-update-state.ts and renders it. Development, Previews and maintenance
// builds render no notice. Recipe pages controlled by the offline worker hide
// this notice; the recipe app announces its own updates.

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
	watchConnectedUpdates,
} from "./website-update.js";

function requireElement<T extends Element>(
	root: ParentNode,
	selector: string,
	type: abstract new () => T,
): T {
	const element = root.querySelector(selector);
	if (!(element instanceof type))
		throw new Error(`Site update notice is missing ${selector}`);
	return element;
}

function loadedRelease(notice: HTMLElement): ReleaseId {
	const release = notice.getAttribute("data-release");
	if (!isReleaseId(release))
		throw new Error(
			`Site update notice needs a full release SHA in data-release, got ${JSON.stringify(release)}`,
		);
	return release;
}

/** Whether a service worker controls the page; never where workers are unsupported. */
const controlled = (): boolean =>
	"serviceWorker" in navigator && navigator.serviceWorker.controller !== null;

/** Starts the notice rendered as `notice`. */
function mountSiteUpdateNotice(notice: HTMLElement): void {
	// biome-ignore lint/security/noSecrets: selector for the live status, not secret material.
	const status = requireElement(notice, '[role="status"]', HTMLElement);
	const details = requireElement(notice, "#site-update-details", HTMLElement);
	const reopenAction = requireElement(
		notice,
		"#site-update-reopen",
		HTMLElement,
	);
	const update = requireElement(
		notice,
		"#site-update-button",
		HTMLButtonElement,
	);
	const later = requireElement(notice, "#site-update-later", HTMLButtonElement);
	const show = requireElement(notice, "#site-update-show", HTMLButtonElement);
	const loaded = loadedRelease(notice);
	let state: NoticeState = initialNotice(
		loaded,
		controlled() ? null : staleUpdateAttempt("site", loaded),
	);
	// Each check or Update and reload request takes the next number; a scheduled
	// check that resolves after a newer one started is ignored.
	let sequence = 0;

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
		reopenAction.hidden = view.reopenHidden;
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
			const release = await readRelease(signal);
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
				console.error("Site update check failed.", ...errorDetails(error));
			return false;
		}
	}

	async function apply() {
		if (state.applying || controlled()) return;
		if (!confirmUpdateReload()) {
			update.focus();
			return;
		}
		state = beginApply(state);
		sequence += 1;
		render();
		try {
			if (!navigator.onLine) throw new Error("Offline");
			const current = await readRelease();
			if (controlled()) {
				state = endApply(state);
			} else {
				const decision = decideApply(state, current);
				if (decision.kind === "reload") {
					reloadForUpdate("site", loaded, decision.target);
					state = endApply(state);
				} else {
					state = decision.state;
				}
			}
		} catch (error) {
			console.error("Site update reload check failed.", ...errorDetails(error));
			state = failApply(state);
		}
		render();
	}

	later.addEventListener("click", () => {
		state = dismiss(state);
		render();
		show.focus();
	});
	show.addEventListener("click", () => {
		state = reopen(state);
		render();
		update.focus();
	});
	update.addEventListener("click", () => {
		apply().catch((error: unknown) => window.reportError(error));
	});
	watchConnectedUpdates(check);
	if ("serviceWorker" in navigator)
		navigator.serviceWorker.addEventListener("controllerchange", render);
	render();
}

const rendered = document.querySelector("#site-update-notice");
if (rendered instanceof HTMLElement) mountSiteUpdateNotice(rendered);
