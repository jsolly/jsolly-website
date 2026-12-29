// Requests to the recipe worker's offline storage. They run only on explicit
// recipe opens, individual print requests and the saved view; nothing is
// saved while a card renders, scrolls or is hovered.
import type { ReleaseId } from "../../lib/release-id.js";
import { reportFailure } from "./recipe-failures.js";
import {
	isRefused,
	parseListReply,
	type RecipeStorageRequest,
	requireSaved,
	type SavedRecipes,
	sortSavedRecipes,
} from "./recipe-offline-protocol.js";
import { askRelease, askWorker, within } from "./recipe-worker-client.js";

const READY_MS = 20_000;
const REPLY_MS = 60_000;

/**
 * The worker that controls the page, or else the active one. Rejects when the
 * browser has no service workers or none is ready within 20 seconds.
 */
async function storageWorker(): Promise<ServiceWorker> {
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
	return worker;
}

/** Sends `message` to `worker` and resolves to its one reply, unread; rejects when none comes within a minute. */
const requestRecipeStorage = (
	worker: ServiceWorker,
	message: RecipeStorageRequest,
): Promise<unknown> =>
	askWorker(
		worker,
		message,
		REPLY_MS,
		`The recipe worker did not answer ${message.type} within a minute.`,
	);

/**
 * What became of a save: the worker stored the recipe, or it still serves
 * another release and saves none of this page's recipes until the reader
 * applies the app's update.
 */
type SaveOutcome = "saved" | "update-first";

/**
 * Saves `release`'s copy of recipe `id`; rejects with the worker's refusal or
 * any failure to reach it. A page loads from the network, so right after a
 * release it is newer than the installed worker, which refuses it. The worker
 * is asked its release only once it refuses, because it still answers for a
 * recipe an earlier release saved.
 */
export async function saveRecipeOffline(
	release: ReleaseId,
	id: string,
): Promise<SaveOutcome> {
	const worker = await storageWorker();
	const reply = await requestRecipeStorage(worker, {
		type: "SAVE_RECIPE",
		id,
		release,
	});
	if (isRefused(reply) && (await askRelease(worker)) !== release) {
		// Another tab can apply the update while the earlier worker answers.
		const { controller } = navigator.serviceWorker;
		return controller === null || controller === worker
			? "update-first"
			: saveRecipeOffline(release, id);
	}
	requireSaved(reply, id, release);
	return "saved";
}

/** The recipes saved on this device that the keto library may show. */
export async function listSavedRecipes(): Promise<SavedRecipes> {
	const records = parseListReply(
		await requestRecipeStorage(await storageWorker(), {
			type: "LIST_SAVED_RECIPES",
		}),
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
