// Requests to the recipe worker's offline storage. They run only on explicit
// recipe opens, individual print requests and the saved view; nothing is
// saved while a card renders, scrolls or is hovered.
import type { ReleaseId } from "../../lib/release-id.js";
import { reportFailure } from "./recipe-failures.js";
import {
	parseListReply,
	type RecipeStorageRequest,
	requireSaved,
	type SavedRecipes,
	sortSavedRecipes,
} from "./recipe-offline-protocol.js";
import { askWorker, within } from "./recipe-worker-client.js";

const READY_MS = 20_000;
const REPLY_MS = 60_000;

/**
 * Sends `message` to the worker that controls the page, or else the active
 * one, and resolves to its one reply, unread. Rejects when the browser has no
 * service workers, none is ready within 20 seconds, or none replies within 60.
 */
async function requestRecipeStorage(
	message: RecipeStorageRequest,
): Promise<unknown> {
	// Browsers without service workers, or pages outside a secure context,
	// have no `navigator.serviceWorker`.
	if (!("serviceWorker" in navigator))
		throw new Error("Offline storage is unavailable in this browser.");
	const container = navigator.serviceWorker;
	const registration = await within(
		READY_MS,
		container.ready,
		"Offline storage is not ready. Reconnect and reopen the recipe.",
	);
	const worker = container.controller ?? registration.active;
	if (!worker) throw new Error("Offline storage is not ready.");
	return askWorker(
		worker,
		message,
		REPLY_MS,
		`The recipe worker did not answer ${message.type} within a minute.`,
	);
}

/**
 * Saves `release`'s copy of recipe `id`. Resolves once the worker has stored
 * it; rejects with its refusal or any failure to reach it.
 */
export async function saveRecipeOffline(
	release: ReleaseId,
	id: string,
): Promise<void> {
	const reply = await requestRecipeStorage({
		type: "SAVE_RECIPE",
		id,
		release,
	});
	requireSaved(reply, id, release);
}

/** The recipes saved on this device that the keto library may show. */
export async function listSavedRecipes(): Promise<SavedRecipes> {
	const records = parseListReply(
		await requestRecipeStorage({ type: "LIST_SAVED_RECIPES" }),
	);
	if (!records.length) return { current: [], older: [] };
	// The keto check loads only once there are records to check.
	const { classifySavedRecipe } = await import("./recipe-publication.js");
	const visible = records.filter((record) => {
		const status = classifySavedRecipe(record);
		if (status === "keto") return true;
		if (status === "unreadable" && record.schemaVersion === 1) {
			reportFailure(
				"recipe-offline",
				"A saved recipe could not be read and was hidden.",
				new Error("Saved recipe nutrition or identity is unreadable."),
			);
		}
		return false;
	});
	return sortSavedRecipes(visible);
}
