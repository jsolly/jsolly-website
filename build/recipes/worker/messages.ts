// Admits the messages recipe pages post the worker. Their types, and the
// replies the worker sends back, are the wire format in
// src/components/recipes/recipe-worker-messages.ts, which the page side
// shares.
import type { WorkerMessage } from "../../../src/components/recipes/recipe-worker-messages.ts";
import { fieldsOf, isString } from "../../../src/lib/guards.ts";
import { isReleaseId } from "../../../src/lib/release-id.ts";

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
