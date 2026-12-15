// The site update notice, the page entry UpdateNotice.astro loads: announces a
// newer deployed release, lets the visitor fold the notice away (Later) and
// reopen it (Show update), and reloads into the offered release on request.
// Development, Previews and maintenance builds render no notice. Recipe pages
// controlled by the offline worker hide it; the recipe app announces its own
// updates.

import { isReleaseId, type ReleaseId } from "./release-id.js";
import {
	confirmUpdateReload,
	readRelease,
	reloadForUpdate,
	staleUpdateAttempt,
	watchConnectedUpdates,
} from "./website-update.js";

const AVAILABLE = "Update available. A new version of this website is ready.";
const STALE_SHELL =
	"This tab still has an older version. Try Update and reload again.";
const TARGET_CHANGED =
	"A different update is now available. Choose Update and reload again when ready.";
const CHECK_FAILED =
	"Could not check the update. Reconnect and try Update and reload again.";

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

/** Whether a service worker controls the page; never where workers are unsupported. */
const controlled = (): boolean =>
	"serviceWorker" in navigator && navigator.serviceWorker.controller !== null;

function mountSiteUpdateNotice(notice: HTMLElement): void {
	// biome-ignore lint/security/noSecrets: selector for the live status, not secret material.
	const status = requireElement(notice, '[role="status"]', HTMLElement);
	const details = requireElement(notice, "#site-update-details", HTMLElement);
	const reopen = requireElement(notice, "#site-update-reopen", HTMLElement);
	const update = requireElement(
		notice,
		"#site-update-button",
		HTMLButtonElement,
	);
	const later = requireElement(notice, "#site-update-later", HTMLButtonElement);
	const show = requireElement(notice, "#site-update-show", HTMLButtonElement);
	const attribute = notice.getAttribute("data-release");
	if (!isReleaseId(attribute))
		throw new Error(
			`Site update notice needs a full release SHA in data-release, got ${JSON.stringify(attribute)}`,
		);
	const loaded: ReleaseId = attribute;

	/** A deployed release other than `loaded`, once a check or a failed reload found one. */
	let detected: ReleaseId | null = controlled()
		? null
		: staleUpdateAttempt("site", loaded);
	let message = detected === null ? AVAILABLE : STALE_SHELL;
	/** The release whose actions the visitor folded away with Later. */
	let dismissed: ReleaseId | null = null;
	let applying = false;
	// Each check or Update and reload request takes the next number; a scheduled
	// check that resolves after a newer one started is ignored.
	let sequence = 0;

	function render() {
		const collapsed = dismissed === detected;
		const target = detected ?? "";
		notice.hidden = controlled() || detected === null;
		// Rewriting the status, even with the same text, re-announces it for a
		// new target.
		if (
			status.textContent !== message ||
			status.getAttribute("data-target") !== target
		)
			status.textContent = message;
		status.setAttribute("data-target", target);
		details.hidden = collapsed;
		reopen.hidden = !collapsed;
		update.disabled = applying;
		later.disabled = applying;
	}

	async function check(signal: AbortSignal): Promise<boolean> {
		if (controlled() || applying) {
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
				!applying &&
				observation === sequence &&
				release !== detected
			) {
				detected = release === loaded ? null : release;
				message = AVAILABLE;
				render();
			}
			return true;
		} catch (error) {
			if (!signal.aborted) console.error("Site update check failed.", error);
			return false;
		}
	}

	/** Reloads only into the release the visitor was offered; a newer one needs a second choice. */
	async function apply() {
		if (applying || controlled()) return;
		if (!confirmUpdateReload()) {
			update.focus();
			return;
		}
		applying = true;
		sequence += 1;
		render();
		try {
			if (!navigator.onLine) throw new Error("Offline");
			const current = await readRelease();
			if (controlled()) {
				// The recipe worker took over; its own notice owns the update.
			} else if (current === loaded) {
				detected = null;
				message = AVAILABLE;
			} else if (current !== detected) {
				detected = current;
				message = TARGET_CHANGED;
			} else {
				reloadForUpdate("site", loaded, current);
			}
		} catch (error) {
			console.error("Site update reload check failed.", error);
			message = CHECK_FAILED;
		}
		applying = false;
		render();
	}

	later.addEventListener("click", () => {
		dismissed = detected;
		render();
		show.focus();
	});
	show.addEventListener("click", () => {
		dismissed = null;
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
