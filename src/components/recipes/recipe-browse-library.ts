// The release's summary download (/recipes/data/summaries/library-<release>.json):
// its path, and the parser that admits it only when it belongs to the page's
// release and holds every field browsing reads.

import {
	fieldsOf,
	isArrayOf,
	isBoolean,
	isFiniteNumber,
	isRecord,
	isString,
} from "../../lib/guards.js";
import type { ReleaseId } from "../../lib/release-id.js";
import {
	dietaryLabels,
	nutritionHighlights,
	SERVING_CHOICES,
} from "./constants.js";
import { isRecipeType } from "./guards.js";
import {
	BrowseDownloadError,
	type ReleaseDownload,
	requireRelease,
} from "./recipe-browse-download.js";
import type {
	NutrientFlags,
	NutritionPill,
	RecipeCardSummary,
	RecipeType,
	SummaryRecipe,
} from "./types.js";

/** A parsed summary download. */
export interface BrowseLibrary {
	readonly schemaVersion: 1;
	readonly release: ReleaseId;
	readonly recipes: readonly SummaryRecipe[];
}

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export function browseLibraryPath(release: ReleaseId): string {
	return `/recipes/data/summaries/library-${release}.json`;
}

const isIdentified = (value: unknown): value is { readonly id: string } => {
	const { id } = fieldsOf(value);
	return isString(id);
};

const isNamed = (
	value: unknown,
): value is { readonly id: string; readonly name: string } => {
	const { id, name } = fieldsOf(value);
	return isString(id) && isString(name);
};

const isNullableNumber = (value: unknown): value is number | null =>
	value === null || isFiniteNumber(value);

const isNutrientFlags = (value: unknown): value is NutrientFlags => {
	const { immune, iron, omega } = fieldsOf(value);
	return isBoolean(immune) && isBoolean(iron) && isBoolean(omega);
};

function isCardImage(value: unknown): value is RecipeCardSummary["image"] {
	if (value === null) return true;
	const { cardSrc, cardSrcset, width, height, alt } = fieldsOf(value);
	return (
		isString(cardSrc) &&
		isString(cardSrcset) &&
		isFiniteNumber(width) &&
		isFiniteNumber(height) &&
		isString(alt)
	);
}

const isNutritionPill = (value: unknown): value is NutritionPill => {
	const { key, label, description } = fieldsOf(value);
	return (
		isString(key) &&
		Object.hasOwn(nutritionHighlights, key) &&
		isString(label) &&
		isString(description)
	);
};

const isDietaryPill = (
	value: unknown,
): value is RecipeCardSummary["dietaryPills"][number] => {
	const { key, label } = fieldsOf(value);
	return isString(key) && Object.hasOwn(dietaryLabels, key) && isString(label);
};

/** A library card, as the library renders it and a returning visit restores it. */
export function isRecipeCardSummary(
	value: unknown,
): value is RecipeCardSummary {
	const {
		id,
		type,
		title,
		image,
		activeMinutes,
		sourceRecipe,
		appliancesNeeded,
		familyOptions,
		netCarbs,
		nutritionPills,
		dietaryPills,
	} = fieldsOf(value);
	return (
		isString(id) &&
		isRecipeType(type) &&
		isString(title) &&
		isCardImage(image) &&
		isNullableNumber(activeMinutes) &&
		isBoolean(sourceRecipe) &&
		isArrayOf(appliancesNeeded, isString) &&
		isArrayOf(familyOptions, isIdentified) &&
		isNullableNumber(netCarbs) &&
		isArrayOf(nutritionPills, isNutritionPill) &&
		isArrayOf(dietaryPills, isDietaryPill)
	);
}

/** A card for the recipe it summarizes. */
const isCard = (
	value: unknown,
	id: string,
	type: RecipeType,
): value is RecipeCardSummary =>
	isRecipeCardSummary(value) && value.id === id && value.type === type;

function isSummaryRecipe(value: unknown): value is SummaryRecipe {
	const {
		id,
		type,
		proteinType,
		vegetarian,
		dumpAndGo,
		starches,
		appliancesNeeded,
		ingredients,
		familyOptions,
		browse,
	} = fieldsOf(value);
	const { card, flags } = fieldsOf(browse);
	return (
		isString(id) &&
		ID.test(id) &&
		isRecipeType(type) &&
		isString(proteinType) &&
		isBoolean(vegetarian) &&
		isBoolean(dumpAndGo) &&
		isArrayOf(starches, isString) &&
		isArrayOf(appliancesNeeded, isString) &&
		isArrayOf(ingredients, isNamed) &&
		isArrayOf(familyOptions, isIdentified) &&
		isCard(card, id, type) &&
		isRecord(flags) &&
		SERVING_CHOICES.every((servings) => isNutrientFlags(flags[servings]))
	);
}

/** Validate the static download once, before filters or card rendering consume it. */
export function parseBrowseLibrary(
	value: unknown,
	release: ReleaseId,
): BrowseLibrary {
	requireRelease(value, release);
	const { schemaVersion, recipes } = fieldsOf(value);
	if (
		schemaVersion !== 1 ||
		!isArrayOf(recipes, isSummaryRecipe) ||
		new Set(recipes.map(({ id }) => id)).size !== recipes.length
	)
		throw new BrowseDownloadError("RECIPE_LIBRARY_INCOMPLETE");
	return { schemaVersion, release, recipes };
}

/** The summary download, for a downloader to fetch and admit. */
export const browseLibraryDownload: ReleaseDownload<BrowseLibrary> = {
	path: browseLibraryPath,
	parse: parseBrowseLibrary,
	incomplete: "RECIPE_LIBRARY_INCOMPLETE",
};
