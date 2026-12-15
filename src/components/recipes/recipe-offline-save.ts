// Saving one recipe for offline use, kept apart from listing so a recipe
// page loads only what saving needs.
import type { ReleaseId } from "../../lib/release-id.js";
import { requestRecipeStorage } from "./recipe-offline.js";
import { parseSaveReply, type SaveReceipt } from "./recipe-offline-protocol.js";

/**
 * Saves `release`'s copy of recipe `id`. Resolves once the worker has stored
 * it; rejects with its refusal or any failure to reach it.
 */
export async function saveRecipeOffline(
	release: ReleaseId,
	id: string,
): Promise<SaveReceipt> {
	const reply = await requestRecipeStorage({
		type: "SAVE_RECIPE",
		id,
		release,
	});
	return parseSaveReply(reply, { id, release });
}
