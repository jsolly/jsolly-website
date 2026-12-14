// A recipe page's preferences live in the library's saved settings
// (localStorage recipes-settings-v1), so the page and the library share them.

import { fieldsOf, isRecord } from "../../lib/guards.ts";
import { BASE_SERVINGS, STORAGE_KEY } from "./constants.ts";
import { validateSettings } from "./recipe-settings.ts";
import {
	readStoredRecord,
	type StoragePorts,
	StoredRecordError,
} from "./recipe-storage.ts";
import type {
	RecipeIndexEntry,
	RecipeSettings,
	SettingsInput,
} from "./types.ts";

/** A recipe page's saved settings and its chosen side. */
export interface RecipePreferences extends RecipeSettings {
	/** The saved side for this recipe, or "" when it has none the recipe offers. */
	readonly side: string;
}

const DEFAULT_PREFERENCES: RecipePreferences = {
	units: "us",
	side: "",
	servings: BASE_SERVINGS,
	familyDiners: 0,
};

/** Filter switches that no longer exist; saving drops them. */
const RETIRED_FILTERS: ReadonlySet<string> = new Set([
	"mealKetoOnly",
	"smoothieKetoOnly",
]);

/** The saved record without retired switches; every unrelated preference stays. */
function currentPreferences(
	saved: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
	const { filters } = saved;
	if (!isRecord(filters)) return saved;
	return {
		...saved,
		filters: Object.fromEntries(
			Object.entries(filters).filter(([key]) => !RETIRED_FILTERS.has(key)),
		),
	};
}

const offersSide = (recipe: RecipeIndexEntry, side: unknown): side is string =>
	recipe.familyOptions.some((option) => option.id === side);

/**
 * The page's settings from the saved record. Each setting the record lacks
 * or no longer allows restores its default (validateSettings); a record that
 * cannot be read is reported and restores every default.
 */
export function readRecipePreferences(
	recipe: RecipeIndexEntry,
	{ storage, reportFailure }: StoragePorts,
): RecipePreferences {
	let saved: Readonly<Record<string, unknown>>;
	try {
		saved = readStoredRecord(storage, STORAGE_KEY);
	} catch (error) {
		reportFailure(
			"recipe-storage-read",
			"Recipe preferences could not be restored; using US imperial and no side.",
			error,
		);
		return DEFAULT_PREFERENCES;
	}
	const { servings, familyDiners, units, familyChoice } = saved;
	const choice = fieldsOf(familyChoice)[recipe.id];
	const side = offersSide(recipe, choice) ? choice : "";
	// A side saved before side diners were counted serves every diner.
	const settings = validateSettings({
		servings,
		units,
		familyDiners:
			familyDiners === undefined && side
				? (servings ?? BASE_SERVINGS)
				: familyDiners,
	});
	return { ...settings, side };
}

/**
 * Saves the page's settings and side into the shared record in one write,
 * keeping every other recipe's side. Returns false and reports a failed save
 * when the browser refuses to read the record (so other recipes' sides are
 * never overwritten) or to save it; a malformed record is reported and
 * replaced.
 */
export function writeRecipePreferences(
	recipe: RecipeIndexEntry,
	settings: SettingsInput,
	{ storage, reportFailure }: StoragePorts,
): boolean {
	let saved: Readonly<Record<string, unknown>>;
	try {
		saved = readStoredRecord(storage, STORAGE_KEY);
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
		saved = {};
	}
	const prior = currentPreferences(saved);
	const { familyChoice } = prior;
	const sides = new Map(Object.entries(fieldsOf(familyChoice)));
	const side = settings.familyChoice?.[recipe.id];
	if (offersSide(recipe, side)) sides.set(recipe.id, side);
	else sides.delete(recipe.id);
	try {
		storage.setItem(
			STORAGE_KEY,
			JSON.stringify({
				...prior,
				...validateSettings(settings),
				familyChoice: Object.fromEntries(sides),
			}),
		);
		return true;
	} catch (error) {
		reportFailure(
			"recipe-storage-write",
			"Recipe preferences could not be saved; changes apply only to this visit.",
			error,
		);
		return false;
	}
}
