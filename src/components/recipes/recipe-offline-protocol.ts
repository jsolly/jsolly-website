// The messages a recipe page sends the recipe service worker's offline
// storage, and the replies it admits. Each request carries a MessagePort, and
// the worker answers once on it.

import { fieldsOf, isInteger, isString } from "../../lib/guards.ts";
import { isReleaseId, type ReleaseId } from "../../lib/release-id.ts";
import { isPackedRecipe } from "./recipe-pack.ts";
import type { Recipe } from "./types.ts";

export type RecipeStorageRequest =
	/** Save the release's copy of a recipe for offline use. */
	| {
			readonly type: "SAVE_RECIPE";
			readonly id: string;
			readonly release: ReleaseId;
	  }
	/** List every recipe saved on this device. */
	| { readonly type: "LIST_SAVED_RECIPES" };

/** A storage request that failed: the worker refused it or its reply is unreadable. */
class RecipeStorageError extends Error {
	override readonly name = "RecipeStorageError";
}

const unreadable = (type: RecipeStorageRequest["type"]) =>
	new RecipeStorageError(`The recipe worker's ${type} reply is unreadable.`);

/** What a save stored: the recipe's id and the release of its saved copy. */
export interface SaveReceipt {
	readonly id: string;
	readonly release: ReleaseId;
}

/** The receipt for saving `id` at `release`; throws the worker's refusal or an unreadable reply. */
export function parseSaveReply(
	reply: unknown,
	{ id, release }: SaveReceipt,
): SaveReceipt {
	const { saved, id: savedId, release: savedRelease, error } = fieldsOf(reply);
	if (saved === true && savedId === id && savedRelease === release)
		return { id, release };
	if (saved === false && isString(error)) throw new RecipeStorageError(error);
	throw unreadable("SAVE_RECIPE");
}

/** One saved recipe as the worker lists it; `recipe` is in the pack format `schemaVersion` names. */
export interface SavedRecord {
	readonly schemaVersion: number;
	readonly id: string;
	readonly release: string;
	readonly recipe: unknown;
}

const isSavedRecord = (value: unknown): value is SavedRecord => {
	const { schemaVersion, id, release } = fieldsOf(value);
	return isInteger(schemaVersion) && isString(id) && isString(release);
};

/** The saved records a list reply carries; throws the worker's refusal or an unreadable reply. */
export function parseListReply(reply: unknown): readonly SavedRecord[] {
	const { recipes, error } = fieldsOf(reply);
	if (Array.isArray(recipes)) {
		const records: unknown[] = recipes;
		if (records.every(isSavedRecord)) return records;
	} else if (isString(error)) throw new RecipeStorageError(error);
	throw unreadable("LIST_SAVED_RECIPES");
}

/** A recipe saved in this release's pack format: it browses, opens and prints offline. */
export interface SavedRecipe {
	readonly id: string;
	readonly release: ReleaseId;
	readonly recipe: Recipe;
}

/** A recipe saved in another pack format: only its saved page opens. */
export interface OlderSavedRecipe {
	readonly id: string;
	/** The saved recipe's title, or its id when the record names none. */
	readonly title: string;
}

export interface SavedRecipes {
	readonly current: readonly SavedRecipe[];
	readonly older: readonly OlderSavedRecipe[];
}

/** Sorts records by pack format; throws for a current-format record that does not hold its recipe. */
export function sortSavedRecipes(
	records: readonly SavedRecord[],
): SavedRecipes {
	const current: SavedRecipe[] = [];
	const older: OlderSavedRecipe[] = [];
	for (const { schemaVersion, id, release, recipe } of records) {
		if (schemaVersion !== 1) {
			const { title } = fieldsOf(recipe);
			older.push({ id, title: isString(title) && title ? title : id });
		} else if (isReleaseId(release) && isPackedRecipe(recipe, id))
			current.push({ id, release, recipe });
		else throw unreadable("LIST_SAVED_RECIPES");
	}
	return { current, older };
}
