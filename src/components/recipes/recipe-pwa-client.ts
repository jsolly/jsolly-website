// Page entry for RecipePwa.astro: binds the browser to the recipe app status.
// Preview builds omit the status, so no cache-first worker registers there;
// development registers none and renders no release to verify against.
import { isReleaseId, type ReleaseId } from "../../lib/release-id.ts";
import { reportError } from "../../lib/report-error.ts";
import { browserUpdatePorts } from "../../lib/website-update.ts";
import { withRecipeActivation } from "./recipe-browse-coordination.ts";
import {
	type DocumentActivation,
	mountRecipePwa,
} from "./recipe-pwa-controller.ts";

function requireElement<T extends Element>(
	root: ParentNode,
	selector: string,
	type: abstract new () => T,
): T {
	const element = root.querySelector(selector);
	if (!(element instanceof type))
		throw new Error(`Recipe app status is missing ${selector}`);
	return element;
}

/** The release this page was built from, which the site update notice carries. */
function loadedRelease(): ReleaseId {
	const release = document
		.querySelector("#site-update-notice")
		?.getAttribute("data-release");
	if (!isReleaseId(release))
		throw new Error(
			`The recipe app needs the page's release in #site-update-notice, got ${JSON.stringify(release)}`,
		);
	return release;
}

// `Document.prerendering` is not in TypeScript's DOM library yet.
const activation: DocumentActivation = {
	get prerendering() {
		return "prerendering" in document && document.prerendering === true;
	},
	addEventListener: (type, listener) =>
		document.addEventListener(type, listener),
	removeEventListener: (type, listener) =>
		document.removeEventListener(type, listener),
};

const status = document.querySelector("#recipe-offline-status");
if (status instanceof HTMLElement && !import.meta.env.DEV) {
	const container = status.closest(".recipe-pwa");
	if (!(container instanceof HTMLElement))
		throw new Error("Recipe app status is outside its .recipe-pwa aside");
	mountRecipePwa(
		{
			container,
			status,
			action: requireElement(container, "#recipe-update-action", HTMLElement),
			reopen: requireElement(container, "#recipe-update-reopen", HTMLElement),
			update: requireElement(
				container,
				"#recipe-update-button",
				HTMLButtonElement,
			),
			later: requireElement(
				container,
				"#recipe-update-later",
				HTMLButtonElement,
			),
			show: requireElement(container, "#recipe-update-show", HTMLButtonElement),
		},
		loadedRelease(),
		{
			...browserUpdatePorts(window),
			// Browsers without service workers, or pages outside a secure
			// context, have no `navigator.serviceWorker`.
			workers: "serviceWorker" in navigator ? navigator.serviceWorker : null,
			channel: () => new MessageChannel(),
			exclusively: (operation) =>
				withRecipeActivation(navigator.locks, operation),
			report: reportError,
			activation,
		},
	);
}
