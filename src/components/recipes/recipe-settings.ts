// Reader settings at their boundaries: links, saved preferences and form
// values arrive untyped, and leave here validated against the choices the
// library offers.

import { fieldsOf, isInteger, isString } from "../../lib/guards.js";
import {
	applianceChoices,
	applianceLimits,
	BASE_SERVINGS,
	defaultAppliances,
	SERVING_CHOICES,
} from "./constants.js";
import type {
	ApplianceInventory,
	ApplianceKey,
	CheckFilter,
	MealFilterOptions,
	RecipeIndexEntry,
	RecipeSettings,
	SavedSettings,
	ServingChoice,
	UnitPreference,
} from "./types.js";

const COUNT = /^\d{1,2}$/u;

// Widened, not cast: reading the choices as unknown[] lets `includes` test
// an unchecked value, and the guard below narrows it.
const SERVINGS: readonly unknown[] = SERVING_CHOICES;
const isServingChoice = (value: unknown): value is ServingChoice =>
	SERVINGS.includes(value);

/** One value per servings choice, in the choices' order. */
export function byServings<Value>(
	make: (servings: ServingChoice) => Value,
): Record<ServingChoice, Value> {
	return { 2: make(2), 4: make(4), 6: make(6), 8: make(8) };
}

const UNITS: readonly unknown[] = [
	"grams",
	"us",
	"metric",
] satisfies UnitPreference[];
const isUnitPreference = (value: unknown): value is UnitPreference =>
	UNITS.includes(value);

const isApplianceKey = (value: string): value is ApplianceKey =>
	Object.hasOwn(applianceChoices, value);

/** Every appliance the library knows, in its controls' order. */
export const APPLIANCE_KEYS: readonly ApplianceKey[] =
	Object.keys(applianceChoices).filter(isApplianceKey);

/** A count written in a link or form (one or two digits); anything else is no count. */
export function parseCount(text: string | null): number | undefined {
	return text !== null && COUNT.test(text) ? Number(text) : undefined;
}

/** A unit system from a link, storage or control; anything unknown is US units. */
export function unitPreference(value: unknown): UnitPreference {
	return isUnitPreference(value) ? value : "us";
}

/** A servings count from a link, storage or control; anything not offered is the base servings. */
export function servingChoice(value: unknown): ServingChoice {
	return isServingChoice(value) ? value : BASE_SERVINGS;
}

/**
 * `settings` with the servings a control chose (anything not offered is the
 * base servings) and side diners capped at them. Units, sides, filters and
 * every other setting stay as they were.
 */
export function withServings<Settings extends RecipeSettings>(
	settings: Settings,
	value: unknown,
): Settings {
	const servings = servingChoice(value);
	return {
		...settings,
		servings,
		familyDiners: clampDiners(servings, settings.familyDiners),
	};
}

/**
 * Side diners for validated servings: a whole number of people from none to
 * every serving. Anything that is not a whole number is none.
 */
export function clampDiners(servings: ServingChoice, value: unknown): number {
	return isInteger(value) ? Math.max(0, Math.min(servings, value)) : 0;
}

export function formatNutrition(
	value: number | null | undefined,
	unit = "",
	decimals = 0,
): string {
	return typeof value === "number" && Number.isFinite(value)
		? `${value.toFixed(decimals)}${unit ? ` ${unit}` : ""}`
		: "Not provided";
}

/** The offered ids of a saved selection, once each, in the order chosen. */
function normalizeSelection(
	value: unknown,
	options: Readonly<Record<string, string>>,
): string[] {
	if (!Array.isArray(value)) return [];
	return [
		...new Set(
			value.filter(
				(item: unknown): item is string =>
					isString(item) && Object.hasOwn(options, item),
			),
		),
	];
}

/** The saved inventory, each appliance clamped to what a kitchen can hold. */
function availableAppliances(value: unknown): ApplianceInventory {
	const saved = fieldsOf(value);
	const inventory: Record<ApplianceKey, number> = { ...defaultAppliances };
	for (const key of APPLIANCE_KEYS) {
		const count = saved[key];
		inventory[key] = Math.max(
			0,
			Math.min(
				applianceLimits[key] ?? 1,
				isInteger(count) ? count : defaultAppliances[key],
			),
		);
	}
	return inventory;
}

/** What saved settings are checked against: the library's recipes and the filter choices it offers. */
export interface SettingsContext extends MealFilterOptions {
	readonly recipes: readonly RecipeIndexEntry[];
	readonly ingredients: Readonly<Record<string, string>>;
}

/** Only sides the named recipe still offers. */
function offeredSides(
	value: unknown,
	recipes: readonly RecipeIndexEntry[],
): Record<string, string> {
	const offered = new Map(
		recipes.map((recipe) => [
			recipe.id,
			new Set(recipe.familyOptions.map((option) => option.id)),
		]),
	);
	const sides: Record<string, string> = {};
	for (const [id, side] of Object.entries(fieldsOf(value)))
		if (isString(side) && offered.get(id)?.has(side)) sides[id] = side;
	return sides;
}

/**
 * The library's saved settings (localStorage recipes-settings-v1), validated
 * key by key: anything missing, of the wrong shape or no longer offered
 * restores its default, so a record an older release saved still shows the
 * library. A family side saved before side diners were counted serves every
 * diner.
 */
export function parseSavedSettings(
	saved: unknown,
	{ recipes, proteins, starches, ingredients }: SettingsContext,
): SavedSettings {
	const {
		servings: savedServings,
		familyDiners: savedDiners,
		units: savedUnits,
		filters: savedFilters,
		appliancesOnHand,
		familyChoice: savedSides,
	} = fieldsOf(saved);
	const filters = fieldsOf(savedFilters);
	const { proteinChoice, starchChoice, ingredientChoice } = filters;
	const flag = (key: CheckFilter) => filters[key] === true;
	const familyChoice = offeredSides(savedSides, recipes);
	const servings = servingChoice(savedServings);
	const familyDiners = clampDiners(
		servings,
		savedDiners === undefined && Object.keys(familyChoice).length
			? servings
			: savedDiners,
	);
	return {
		servings,
		familyDiners,
		units: unitPreference(savedUnits),
		filters: {
			proteinChoice: normalizeSelection(proteinChoice, proteins),
			starchChoice: normalizeSelection(starchChoice, starches),
			ingredientChoice: normalizeSelection(ingredientChoice, ingredients),
			vegetarianOnly: flag("vegetarianOnly"),
			immuneSupport: flag("immuneSupport"),
			ironRich: flag("ironRich"),
			omega3: flag("omega3"),
			dumpAndGo: flag("dumpAndGo"),
		},
		appliancesOnHand: availableAppliances(appliancesOnHand),
		familyChoice,
	};
}
