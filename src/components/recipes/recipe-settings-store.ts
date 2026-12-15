// The reader's saved settings (localStorage recipes-settings-v1), which the
// library and every recipe page share. This module alone reads and writes the
// record; each read validates it key by key (parseSavedSettings).

import { fieldsOf } from "../../lib/guards.js";
import { STORAGE_KEY } from "./constants.js";
import { reportFailure } from "./recipe-failures.js";
import { parseSavedSettings, type SettingsContext } from "./recipe-settings.js";
import { readStoredRecord, StoredRecordError } from "./recipe-storage.js";
import type {
	CookingSettings,
	RecipeIndexEntry,
	SavedSettings,
} from "./types.js";

/**
 * The saved settings checked against `context`, or null when the record
 * cannot be read, which is reported; the caller then restores the defaults.
 */
export function readSavedSettings(
	context: SettingsContext,
): SavedSettings | null {
	try {
		return parseSavedSettings(readStoredRecord(STORAGE_KEY), context);
	} catch (error) {
		reportFailure(
			"recipe-storage-read",
			"Recipe settings could not be restored; using defaults.",
			error,
		);
		return null;
	}
}

/** Writes `record` as the saved settings; false, and reported, when the browser refuses. */
function store(record: object): boolean {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
		return true;
	} catch (error) {
		reportFailure(
			"recipe-storage-write",
			"Recipe settings could not be saved; changes apply only to this visit.",
			error,
		);
		return false;
	}
}

/** Saves the library's whole settings in place of the record. */
export function writeSavedSettings(settings: SavedSettings): boolean {
	return store(settings);
}

/**
 * Saves a recipe page's settings and side into the record in one write,
 * keeping the library's filters and appliances and every other recipe's side.
 * Returns false and reports a failed save when the browser refuses to read the
 * record (so other recipes' sides are never overwritten) or to save it; a
 * malformed record is reported and replaced.
 */
export function writeRecipeSettings(
	recipe: RecipeIndexEntry,
	settings: CookingSettings,
): boolean {
	let prior: Readonly<Record<string, unknown>>;
	try {
		prior = readStoredRecord(STORAGE_KEY);
	} catch (error) {
		if (!(error instanceof StoredRecordError)) {
			reportFailure(
				"recipe-storage-write",
				"Recipe settings could not be read, so preferences were not saved; changes apply only to this visit.",
				error,
			);
			return false;
		}
		reportFailure(
			"recipe-storage-read",
			"Recipe settings were not a JSON object; saving preferences replaced them.",
			error,
		);
		prior = {};
	}
	const { familyChoice } = prior;
	const sides = new Map(Object.entries(fieldsOf(familyChoice)));
	const side = settings.familyChoice[recipe.id];
	if (side !== undefined && recipe.familyOptions.some(({ id }) => id === side))
		sides.set(recipe.id, side);
	else sides.delete(recipe.id);
	const { servings, familyDiners, units } = settings;
	return store({
		...prior,
		servings,
		familyDiners,
		units,
		familyChoice: Object.fromEntries(sides),
	});
}
