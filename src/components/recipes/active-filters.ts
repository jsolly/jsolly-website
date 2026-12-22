import {
	nutritionHighlights,
	nutritionThresholds,
	proteins,
	starchOptions,
} from "./constants.js";
import type {
	CheckFilter,
	ChoiceFilter,
	RecipeFilters,
	RecipeType,
} from "./types.js";

/** What removing one chip clears: a chosen id, a checked filter, or the search. */
type FilterTarget =
	| { readonly key: ChoiceFilter; readonly value: string }
	| { readonly key: CheckFilter }
	| { readonly key: "query" };
/** One removable chip for something that narrows the results. */
export type FilterChip = FilterTarget & { readonly label: string };

/** Where the chips are shown, and what the collection's filters apply to. */
interface ChipContext {
	readonly collection: RecipeType;
	/** Whether the collection has an iron-rich recipe, so Iron-rich applies. */
	readonly hasIron: boolean;
	/** Smoothie ingredient names by id. */
	readonly ingredientLabels: Readonly<Record<string, string>>;
}

/** One nutrition check: its filter, label and, for a nutrient highlight, its threshold. */
interface NutritionCheck {
	readonly key: CheckFilter;
	readonly label: string;
	readonly threshold?: string;
}

/**
 * The checks a collection offers, in the Filters section's order: Vegetarian
 * and Dump and go on meals only, and Iron-rich only where the collection has
 * an iron-rich recipe, as browseFilterSettings applies them.
 */
export function nutritionChecks(
	collection: RecipeType,
	hasIron: boolean,
): NutritionCheck[] {
	const { immune, iron, omega } = nutritionHighlights;
	const { immuneSupport, ironRich, omega3 } = nutritionThresholds;
	return [
		...(collection === "meal"
			? ([
					{ key: "vegetarianOnly", label: "Vegetarian" },
					{ key: "dumpAndGo", label: "Dump and go" },
				] as const)
			: []),
		{ key: "immuneSupport", label: immune.label, threshold: immuneSupport },
		...(hasIron
			? ([{ key: "ironRich", label: iron.label, threshold: ironRich }] as const)
			: []),
		{ key: "omega3", label: omega.label, threshold: omega3 },
	];
}

/**
 * What narrows the collection's results, one chip each in the controls' order:
 * the chosen proteins and carbs (meals) or ingredients (smoothies), each
 * checked filter, then the search. Only filters the browse applies count, as
 * in browseFilterSettings: proteins and carbs on meals, ingredients on
 * smoothies, and the checks the collection offers.
 * Appliances are the reader's kitchen, not a filter, so they never appear.
 */
export function activeFilters(
	filters: RecipeFilters,
	query: string,
	{ collection, hasIron, ingredientLabels }: ChipContext,
): FilterChip[] {
	const choices: readonly (readonly [
		ChoiceFilter,
		Readonly<Record<string, string>>,
	])[] =
		collection === "meal"
			? [
					["proteinChoice", proteins],
					["starchChoice", starchOptions],
				]
			: [["ingredientChoice", ingredientLabels]];
	const chips: FilterChip[] = choices.flatMap(([key, labels]) =>
		filters[key].map((value) => ({
			key,
			value,
			label: labels[value] ?? value,
		})),
	);
	for (const { key, label } of nutritionChecks(collection, hasIron))
		if (filters[key]) chips.push({ key, label });
	const search = query.trim();
	if (search) chips.push({ key: "query", label: `“${search}”` });
	return chips;
}

/** The filters with one chip's choice removed (search chips are cleared by the caller). */
export function withoutFilter(
	filters: RecipeFilters,
	chip: FilterTarget,
): RecipeFilters {
	if (chip.key === "query") return filters;
	if ("value" in chip)
		return {
			...filters,
			[chip.key]: filters[chip.key].filter((value) => value !== chip.value),
		};
	return { ...filters, [chip.key]: false };
}

/**
 * The filters with every shown chip removed. Filters the collection does not
 * apply (meal choices on smoothies) stay saved for when they apply again.
 */
export function withoutFilters(
	filters: RecipeFilters,
	chips: readonly FilterTarget[],
): RecipeFilters {
	return chips.reduce(withoutFilter, filters);
}
