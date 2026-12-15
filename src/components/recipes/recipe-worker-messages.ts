// The wire format between recipe pages and the recipe service worker: the
// messages a page posts and the replies the worker sends back on the
// MessagePort a request carries. Types only, with no DOM or worker globals, so
// both the page (recipe-offline-protocol.ts, recipe-pwa-controller.ts) and the
// worker (build/recipes/worker/messages.ts) import it.
import type { ReleaseId } from "../../lib/release-id.js";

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

/** A reply the worker posts on the `MessagePort` a request transferred. */
export type WorkerReply =
	| {
			readonly saved: true;
			readonly id: string;
			readonly release: string;
	  }
	| { readonly saved: false; readonly error: string }
	| { readonly recipes: readonly SavedListing[] }
	| { readonly error: string }
	| { readonly release: ReleaseId };
