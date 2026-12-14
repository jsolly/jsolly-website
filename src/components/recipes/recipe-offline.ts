// Requests to the recipe worker's offline storage. They run only on explicit
// recipe opens, individual print requests and the saved view; nothing is
// saved while a card renders, scrolls or is hovered.
import {
	parseListReply,
	type RecipeStorageRequest,
	type SavedRecipes,
	sortSavedRecipes,
} from "./recipe-offline-protocol.js";

const READY_MS = 20_000;
const REPLY_MS = 60_000;

/** `promise`, unless `ms` pass first: then `timedOut()`. */
function within<Value>(
	ms: number,
	promise: Promise<Value>,
	timedOut: () => Error,
): Promise<Value> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(timedOut()), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * Sends `message` to the worker that controls the page, or else the active
 * one, and resolves to its one reply, unread. Rejects when the browser has no
 * service workers, none is ready within 20 seconds, or none replies within 60.
 */
export async function requestRecipeStorage(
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
		() =>
			new Error(
				"Offline storage is not ready. Reconnect and reopen the recipe.",
			),
	);
	const worker = container.controller ?? registration.active;
	if (!worker) throw new Error("Offline storage is not ready.");
	const channel = new MessageChannel();
	const reply = new Promise<unknown>((resolve) => {
		channel.port1.onmessage = (event: MessageEvent<unknown>) =>
			resolve(event.data);
	});
	try {
		worker.postMessage(message, [channel.port2]);
		return await within(
			REPLY_MS,
			reply,
			() =>
				new Error(
					`The recipe worker did not answer ${message.type} within a minute.`,
				),
		);
	} finally {
		channel.port1.close();
		channel.port2.close();
	}
}

/** The recipes saved on this device that the keto library may show. */
export async function listSavedRecipes(): Promise<SavedRecipes> {
	const records = parseListReply(
		await requestRecipeStorage({ type: "LIST_SAVED_RECIPES" }),
	);
	if (!records.length) return { current: [], older: [] };
	// The keto check loads only once there are records to check.
	const { isKetoSavedRecipe } = await import("./recipe-publication.js");
	return sortSavedRecipes(records.filter(isKetoSavedRecipe));
}
