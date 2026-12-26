// Shareable recipe and collection links. Their GET format (servings, units,
// starch=<id>:<side>,…, sideDiners) is public: old shares must keep reading
// the same way, so every parameter is parsed explicitly here.
import { BASE_SERVINGS, COLLECTION_PATHS } from "./constants.js";
import { isRecipeType } from "./guards.js";
import {
	clampDiners,
	parseCount,
	servingChoice,
	unitPreference,
} from "./recipe-settings.js";
import retired from "./retired-recipes.json" with { type: "json" };
import type { CookingSettings, RecipeIndexEntry, RecipeType } from "./types.js";

/** What a recipe link carries: its target recipe (or "") and the reader's settings. */
export interface RecipeLink extends CookingSettings {
	readonly recipeId: string;
	readonly dressing: string;
}
/** What a recipe page link reads of its recipe. */
type LinkedRecipe = Pick<RecipeIndexEntry, "id" | "familyOptions"> & {
	readonly dressing?: { readonly swap: { readonly id: string } };
};

/** The query parameters a recipe link carries the reader's settings in. */
export const SETTINGS_PARAMS = [
	"servings",
	"units",
	"starch",
	"sideDiners",
	"dressing",
] as const;

const collectionAt = (pathname: string): RecipeType | undefined =>
	Object.keys(COLLECTION_PATHS)
		.filter(isRecipeType)
		.find((type) => COLLECTION_PATHS[type] === pathname);

/** Whether `side` names one of the recipe's optional sides. */
const offers = (
	recipe: LinkedRecipe | undefined,
	side: unknown,
): side is string =>
	recipe?.familyOptions.some((option) => option.id === side) ?? false;

/**
 * Reads a recipe link's settings and target (its /recipes/<id>/ page or
 * #<id> hash). Explicit settings override the addressed recipe's saved side,
 * including older shares that represent None by omitting starch.
 *
 * A setting the link names wins over the reader's saved one even when the
 * link's value is unreadable: `servings=lots` means the library's four
 * servings, not the reader's saved choice, as links have always read.
 */
export function readRecipeURL(
	url: URL,
	recipes: readonly RecipeIndexEntry[],
	defaults: CookingSettings,
): RecipeLink {
	const { searchParams: params } = url;
	const byId = new Map(recipes.map((recipe) => [recipe.id, recipe]));
	const recipeById = (id: string) => byId.get(id);
	const servings = params.has("servings")
		? servingChoice(parseCount(params.get("servings")))
		: defaults.servings;
	const units = params.has("units")
		? unitPreference(params.get("units"))
		: defaults.units;
	const recipeId =
		recipes.find(
			(recipe) =>
				url.pathname === `/recipes/${recipe.id}/` ||
				url.hash === `#${recipe.id}`,
		)?.id ?? "";
	const explicitSettings = SETTINGS_PARAMS.some((key) => params.has(key));
	// A collection print link lists every chosen side in that collection, so its
	// starch replaces the reader's saved sides for all of that collection.
	const collection = params.has("starch")
		? collectionAt(url.pathname)
		: undefined;
	const addressed = (id: string) =>
		(explicitSettings && id === recipeId) ||
		(collection !== undefined && recipeById(id)?.type === collection);
	const familyChoice: Record<string, string> = {};
	for (const [id, side] of Object.entries(defaults.familyChoice))
		if (!addressed(id)) familyChoice[id] = side;
	let explicitSide = false;
	for (const part of (params.get("starch") ?? "").split(",")) {
		const [id = "", side] = part.split(":");
		if (offers(recipeById(id), side)) {
			familyChoice[id] = side;
			explicitSide = true;
		}
	}
	// Old links selected a side for every diner. New shared links carry an
	// explicit count, while an ordinary visit can retain the saved preference.
	const familyDiners = clampDiners(
		servings,
		params.has("sideDiners")
			? parseCount(params.get("sideDiners"))
			: explicitSide
				? servings
				: defaults.familyDiners,
	);
	// A recipe page checks the dressing against its recipe's own.
	const dressing = params.get("dressing") ?? "";
	return { servings, units, familyDiners, familyChoice, dressing, recipeId };
}

/**
 * Servings, units and the chosen side of each of `recipes`, with the side
 * diner count whenever a side is chosen. Shared by recipe and collection links.
 */
function settingsParams(
	recipes: readonly LinkedRecipe[],
	{ servings, units, familyDiners, familyChoice }: CookingSettings,
): URLSearchParams {
	const sides = recipes.flatMap((recipe) => {
		const side = familyChoice[recipe.id];
		return offers(recipe, side) ? [`${recipe.id}:${side}`] : [];
	});
	const params = new URLSearchParams({
		servings: String(servings),
		units,
		starch: sides.join(","),
	});
	if (sides.length) params.set("sideDiners", String(familyDiners));
	return params;
}

/** The shareable link to a recipe page with the reader's servings, optional side and swapped dressing. */
export function recipeHref(
	recipe: LinkedRecipe,
	settings: CookingSettings,
): string {
	const params = settingsParams([recipe], settings);
	const swap = recipe.dressing?.swap.id;
	if (swap !== undefined && settings.dressing === swap)
		params.set("dressing", swap);
	return `/recipes/${recipe.id}/?${params}`;
}

/**
 * A collection page link carrying the reader's servings, units and every
 * selected side in that collection, for printing the whole collection in
 * Safari.
 */
export function collectionHref(
	collection: RecipeType,
	settings: CookingSettings,
	recipes: readonly RecipeIndexEntry[],
): string {
	return `${COLLECTION_PATHS[collection]}?${settingsParams(
		recipes.filter((recipe) => recipe.type === collection),
		settings,
	)}`;
}

/**
 * Default browsing links point directly to the canonical page. Shared links
 * still carry explicit defaults so they override a recipient's preferences.
 */
export function recipeBrowseHref(
	recipe: LinkedRecipe,
	settings: CookingSettings,
): string {
	const { servings, units, familyChoice } = settings;
	const hasSide = offers(recipe, familyChoice[recipe.id]);
	return servings === BASE_SERVINGS && units === "us" && !hasSide
		? `/recipes/${recipe.id}/`
		: recipeHref(recipe, settings);
}

/** Keep explicit choices in the current URL so reloads retain the visible recipe. */
export function recipePageURL(
	url: URL,
	recipe: LinkedRecipe,
	settings: CookingSettings,
): URL {
	const next = new URL(url);
	for (const key of SETTINGS_PARAMS) next.searchParams.delete(key);
	const selected = new URL(recipeHref(recipe, settings), next);
	for (const [key, value] of selected.searchParams)
		next.searchParams.set(key, value);
	return next;
}

const retiredIds: ReadonlySet<string> = new Set(retired.map(({ id }) => id));

/** Known legacy fragments have an explicit notice at their original recipe URL. */
export function retiredRecipePath(id: string): string | null {
	return retiredIds.has(id) ? `/recipes/${id}/` : null;
}
