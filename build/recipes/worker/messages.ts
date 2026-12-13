// The messages recipe pages post the worker, and the replies it sends back on
// the MessagePort a request carries. The storage requests and their replies
// are the wire format src/components/recipes/recipe-offline-protocol.ts
// speaks from the page; this side stays free of that module's browser-window
// bindings so it compiles for a service worker.
import { fieldsOf, isString } from "../../../src/components/recipes/guards.ts";
import { isReleaseId, type ReleaseId } from "../../../src/lib/release-id.ts";

export type WorkerMessage =
	/** Save the release's copy of a recipe for offline use. */
	| {
			readonly type: "SAVE_RECIPE";
			readonly id: string;
			readonly release: ReleaseId;
	  }
	/** List every recipe saved on this device. */
	| { readonly type: "LIST_SAVED_RECIPES" }
	/** Ask which release this worker serves; the reply carries it. */
	| { readonly type: "RECIPE_VERSION" }
	/** Activate this waiting worker now, if it serves `release`. */
	| { readonly type: "ACTIVATE_RECIPE_UPDATE"; readonly release: string }
	/** The sending document finished loading `release`'s shell. */
	| { readonly type: "RECIPE_CLIENT_READY"; readonly release: ReleaseId };

/** One saved recipe as a list reply carries it; `recipe` is in the pack format `schemaVersion` names. */
export interface SavedListing {
	readonly schemaVersion: number;
	readonly id: string;
	readonly release: string;
	readonly savedAt: number;
	readonly recipe: unknown;
}

type WorkerReply =
	| {
			readonly saved: true;
			readonly id: string;
			readonly release: string;
	  }
	| { readonly saved: false; readonly error: string }
	| { readonly recipes: readonly SavedListing[] }
	| { readonly error: string }
	| { readonly release: ReleaseId };

/** Where the worker answers a request: the `MessagePort` the request transferred. */
export interface ReplyPort {
	postMessage(reply: WorkerReply): void;
}

/** The message `data` carries, or null for anything no current page sends. */
export function parseWorkerMessage(data: unknown): WorkerMessage | null {
	const { type, id, release } = fieldsOf(data);
	switch (type) {
		case "SAVE_RECIPE":
			return isString(id) && isReleaseId(release)
				? { type, id, release }
				: null;
		case "LIST_SAVED_RECIPES":
		case "RECIPE_VERSION":
			return { type };
		case "ACTIVATE_RECIPE_UPDATE":
			return isString(release) ? { type, release } : null;
		case "RECIPE_CLIENT_READY":
			return isReleaseId(release) ? { type, release } : null;
		default:
			return null;
	}
}
