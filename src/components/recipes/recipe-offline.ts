// Requests to the recipe worker's offline storage. They run only on explicit
// recipe opens, individual print requests and the saved view; nothing is
// saved while a card renders, scrolls or is hovered.
import type { Timers } from "../../lib/ports.ts";
import {
	parseListReply,
	type RecipeStorageRequest,
	type SavedRecipes,
	sortSavedRecipes,
} from "./recipe-offline-protocol.ts";

/** A service worker, as far as storage requests reach it. */
export interface RecipeWorker {
	postMessage(message: RecipeStorageRequest, transfer: Transferable[]): void;
}

export interface RecipeStoragePorts {
	/** The page's service worker container; null where the browser has none. */
	readonly container: {
		readonly ready: Promise<{ readonly active: RecipeWorker | null }>;
		readonly controller: RecipeWorker | null;
	} | null;
	readonly timers: Timers;
}

const READY_MS = 20_000;
const REPLY_MS = 60_000;

/** `promise`, unless `ms` pass first: then `timedOut()`. */
function within<Value>(
	timers: Timers,
	ms: number,
	promise: Promise<Value>,
	timedOut: () => Error,
): Promise<Value> {
	return new Promise((resolve, reject) => {
		const cancel = timers.after(ms, () => reject(timedOut()));
		promise.then(
			(value) => {
				cancel();
				resolve(value);
			},
			(error: unknown) => {
				cancel();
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
	{ container, timers }: RecipeStoragePorts,
	message: RecipeStorageRequest,
): Promise<unknown> {
	if (!container)
		throw new Error("Offline storage is unavailable in this browser.");
	const registration = await within(
		timers,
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
			timers,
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
export async function listSavedRecipes(
	ports: RecipeStoragePorts,
): Promise<SavedRecipes> {
	const records = parseListReply(
		await requestRecipeStorage(ports, { type: "LIST_SAVED_RECIPES" }),
	);
	if (!records.length) return { current: [], older: [] };
	// The keto check loads only once there are records to check.
	const { isKetoSavedRecipe } = await import("./recipe-publication.ts");
	return sortSavedRecipes(records.filter(isKetoSavedRecipe));
}

/** Binds the storage ports to a browser window. */
export function browserRecipeStoragePorts(window: Window): RecipeStoragePorts {
	const { navigator } = window;
	return {
		// Browsers without service workers, or pages outside a secure context,
		// have no `navigator.serviceWorker`.
		container: "serviceWorker" in navigator ? navigator.serviceWorker : null,
		timers: {
			after(delayMs, callback) {
				const timer = window.setTimeout(callback, delayMs);
				return () => window.clearTimeout(timer);
			},
		},
	};
}
