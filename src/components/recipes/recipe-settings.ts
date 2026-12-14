// Reader settings at their boundaries: links, saved preferences and form
// values arrive untyped, and leave here validated against the choices the
// library offers.

import { fieldsOf, isInteger, isString } from "../../lib/guards.js";
import {
	applianceChoices,
	applianceLimits,
	BASE_SERVINGS,
	DEFAULT_FILTERS,
	defaultAppliances,
	proteins,
	SERVING_CHOICES,
	starchOptions,
} from "./constants.js";
import type {
	ApplianceInventory,
	ApplianceKey,
	CheckFilter,
	RecipeIndexEntry,
	RecipeSettings,
	SavedSettings,
	ServingChoice,
	SettingsInput,
	UnitPreference,
} from "./types.js";

export const UNIT_LABELS: Readonly<Record<UnitPreference, string>> = {
	grams: "Grams",
	us: "US imperial",
	metric: "Metric",
};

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

const isUnitPreference = (value: unknown): value is UnitPreference =>
	isString(value) && Object.hasOwn(UNIT_LABELS, value);

export const isApplianceKey = (value: string): value is ApplianceKey =>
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
 * The boundary validator for a whole settings record from a link, storage or
 * controls: servings must be an offered choice, side diners a whole number of
 * people (at most the servings) and units a known system. Anything else,
 * including a setting the record omits or text a caller forgot to parse,
 * restores that setting's default, so validating part of a record resets the
 * rest: change one setting of settings already held with `withServings`.
 *
 * Restoring defaults is this boundary's recovery policy, not a lapse: a stale
 * link or a record an older release saved must still show the library, so
 * one bad setting resets itself rather than failing the page. Settings the
 * code builds itself are typed RecipeSettings and never pass through here.
 */
export function validateSettings({
	servings,
	familyDiners,
	units,
}: SettingsInput = {}): RecipeSettings {
	const validServings = servingChoice(servings);
	return {
		servings: validServings,
		familyDiners: clampDiners(validServings, familyDiners),
		units: unitPreference(units),
	};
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
export function normalizeSelection(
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

/** A choice is unavailable when it is not picked and picking it would match nothing. */
export function choiceUnavailable(
	picked: boolean,
	wouldMatch: () => boolean,
): boolean {
	return !picked && !wouldMatch();
}

/**
 * Appliances that may be counted (constants.ts applianceLimits) hold up to
 * their limit; every other appliance is on hand (1) or not (0).
 */
const APPLIANCE_LIMITS: Readonly<Partial<Record<ApplianceKey, number>>> =
	applianceLimits;

/** The saved inventory, each appliance clamped to what a kitchen can hold. */
export function availableAppliances(value: unknown): ApplianceInventory {
	const saved = fieldsOf(value);
	const inventory: Record<ApplianceKey, number> = { ...defaultAppliances };
	for (const key of APPLIANCE_KEYS) {
		const count = saved[key];
		inventory[key] = Math.max(
			0,
			Math.min(
				APPLIANCE_LIMITS[key] ?? 1,
				isInteger(count) ? count : defaultAppliances[key],
			),
		);
	}
	return inventory;
}

/** What saved settings are checked against: the library's recipes and its smoothie ingredient choices. */
export interface SettingsContext {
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
 * restores its default. A family side saved before side diners were counted
 * serves every diner.
 */
export function parseSavedSettings(
	saved: unknown,
	{ recipes, ingredients }: SettingsContext,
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
	const { servings, units } = validateSettings({
		servings: savedServings,
		units: savedUnits,
	});
	const familyDiners = clampDiners(
		servings,
		savedDiners === undefined && Object.keys(familyChoice).length
			? servings
			: savedDiners,
	);
	return {
		servings,
		familyDiners,
		units,
		filters: {
			...DEFAULT_FILTERS,
			proteinChoice: normalizeSelection(proteinChoice, proteins),
			starchChoice: normalizeSelection(starchChoice, starchOptions),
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
