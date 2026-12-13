// Page entry for UpdateNotice.astro: binds the browser to the site update
// notice. Development, Previews and maintenance builds render no notice.
import {
	browserWorkerControl,
	mountSiteUpdateNotice,
} from "./site-update-notice.js";
import { browserUpdatePorts } from "./website-update.js";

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

const notice = document.querySelector("#site-update-notice");
if (notice instanceof HTMLElement)
	mountSiteUpdateNotice(
		{
			notice,
			// biome-ignore lint/security/noSecrets: selector for the live status, not secret material.
			status: requireElement(notice, '[role="status"]', HTMLElement),
			details: requireElement(notice, "#site-update-details", HTMLElement),
			reopen: requireElement(notice, "#site-update-reopen", HTMLElement),
			update: requireElement(notice, "#site-update-button", HTMLButtonElement),
			later: requireElement(notice, "#site-update-later", HTMLButtonElement),
			show: requireElement(notice, "#site-update-show", HTMLButtonElement),
		},
		{
			...browserUpdatePorts(window),
			workers: browserWorkerControl(navigator),
		},
	);
