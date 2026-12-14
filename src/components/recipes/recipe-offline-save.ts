// Saving one recipe for offline use, kept apart from listing so a recipe
// page loads only what saving needs.
import { isReleaseId, type ReleaseId } from "../../lib/release-id.js";
import {
	type RecipeStoragePorts,
	requestRecipeStorage,
} from "./recipe-offline.js";
import { parseSaveReply, type SaveReceipt } from "./recipe-offline-protocol.js";

/**
 * Saves `release`'s copy of recipe `id`. Resolves once the worker has stored
 * it; rejects with its refusal or any failure to reach it.
 */
export async function saveRecipeOffline(
	ports: RecipeStoragePorts,
	release: ReleaseId,
	id: string,
): Promise<SaveReceipt> {
	const reply = await requestRecipeStorage(ports, {
		type: "SAVE_RECIPE",
		id,
		release,
	});
	return parseSaveReply(reply, { id, release });
}

/**
 * The release the page was built from, which the site update notice carries
 * in `data-release`. Throws on a page without one (development and Preview
 * builds render no notice), where no saved copy can match the worker's.
 */
export function pageRelease(document: ParentNode): ReleaseId {
	const release = document
		.querySelector("#site-update-notice")
		?.getAttribute("data-release");
	if (!isReleaseId(release))
		throw new Error(
			`Offline saving needs the page's release in #site-update-notice, got ${JSON.stringify(release)}`,
		);
	return release;
}
