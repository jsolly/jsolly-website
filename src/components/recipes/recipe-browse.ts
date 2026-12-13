// Browsing a collection: the native GET contract, the filters a collection
// applies, seeded order and pagination. Shared by the server-rendered
// browse, the static first page and the hydrated library.
import { RECIPE_BATCH_SIZE } from "./constants.ts";
import {
	matchesRecipe,
	nutrientFilters,
	type RecipeCriteria,
	smoothieIngredientChoices,
} from "./nutrient-filters.ts";
import { orderRecipeIds } from "./recipe-order.ts";
import {
	buildRecipeSearchIndex,
	type RecipeSearchIndex,
	searchRecipes,
} from "./recipe-search.ts";
import {
	APPLIANCE_KEYS,
	parseCount,
	parseSavedSettings,
} from "./recipe-settings.ts";
import type {
	BrowseRecipe,
	CheckFilter,
	ChoiceFilter,
	Recipe,
	RecipeType,
	SavedSettings,
	ServingChoice,
} from "./types.ts";

/** What a browse shows: the reader's settings, search text and shuffle seed. */
export interface BrowseState {
	readonly settings: SavedSettings;
	readonly query: string;
	/** Orders results by a seeded shuffle; empty keeps library order. */
	readonly seed: string;
	/**
	 * The release's search index at the chosen servings. Without one, a search
	 * indexes the browsed recipes themselves, which must then be published in full.
	 */
	readonly searchIndex?: RecipeSearchIndex;
}
/** A browse request: what to show, and which page of it. */
export interface BrowseRequest extends BrowseState {
	/** The requested page, counted from 1. */
	readonly page: number;
}
export interface BrowsePage<Browsed extends BrowseRecipe> {
	readonly recipes: readonly Browsed[];
	readonly total: number;
	/** The page shown: the requested page, clamped to the pages there are. */
	readonly page: number;
	readonly nextPage: number | null;
}

const PAGE = /^[1-9]\d{0,8}$/u;
const SEED = /^[a-zA-Z0-9-]{1,64}$/u;
const MAX_QUERY = 200;
const MAX_CHOICES = 100;
const SELECTIONS: readonly ChoiceFilter[] = [
	"proteinChoice",
	"starchChoice",
	"ingredientChoice",
];
const FLAGS: readonly CheckFilter[] = [
	"vegetarianOnly",
	"immuneSupport",
	"ironRich",
	"omega3",
	"dumpAndGo",
];

/**
 * GET contract: repeated selection keys; flags=1; servings, units,
 * q (maximum 200 characters), seed (maximum 64 alphanumeric/hyphen characters),
 * appliance.<canonical appliance key>=integer. browse=1 opts into server rendering;
 * shuffle=1 requests a fresh seed from the request handler.
 */
export function parseBrowseParams(
	params: URLSearchParams,
	recipes: readonly BrowseRecipe[],
): BrowseRequest {
	const choices = (key: ChoiceFilter) =>
		params.getAll(key).slice(0, MAX_CHOICES);
	const flag = (key: CheckFilter) => params.get(key) === "1";
	const settings = parseSavedSettings(
		{
			servings: parseCount(params.get("servings")),
			units: params.get("units"),
			filters: {
				proteinChoice: choices("proteinChoice"),
				starchChoice: choices("starchChoice"),
				ingredientChoice: choices("ingredientChoice"),
				vegetarianOnly: flag("vegetarianOnly"),
				immuneSupport: flag("immuneSupport"),
				ironRich: flag("ironRich"),
				omega3: flag("omega3"),
				dumpAndGo: flag("dumpAndGo"),
			},
			appliancesOnHand: Object.fromEntries(
				APPLIANCE_KEYS.map((key) => [
					key,
					parseCount(params.get(`appliance.${key}`)),
				]),
			),
		},
		{ recipes, ingredients: smoothieIngredientChoices(recipes) },
	);
	const seed = params.get("seed") ?? "";
	const page = params.get("page") ?? "";
	return {
		settings,
		query: (params.get("q") ?? "").slice(0, MAX_QUERY),
		seed: SEED.test(seed) ? seed : "",
		page: PAGE.test(page) ? Number(page) : 1,
	};
}

/** The same collection-specific mapping as RecipeLibrary's hydrated controls. */
export function browseFilterSettings(
	recipes: readonly BrowseRecipe[],
	collection: RecipeType,
	{ settings }: Pick<BrowseState, "settings">,
): RecipeCriteria {
	const { filters, servings, appliancesOnHand } = settings;
	const meal = collection === "meal";
	return {
		protein: meal ? filters.proteinChoice : [],
		vegetarian: meal && filters.vegetarianOnly,
		dumpAndGo: meal && filters.dumpAndGo,
		starch: meal ? filters.starchChoice : [],
		ingredients: collection === "smoothie" ? filters.ingredientChoice : [],
		immune: filters.immuneSupport,
		iron:
			filters.ironRich &&
			recipes.some(
				(recipe) =>
					recipe.type === collection && nutrientFilters(recipe, servings).iron,
			),
		omega: filters.omega3,
		appliances: appliancesOnHand,
	};
}

const isPublished = (recipe: BrowseRecipe): recipe is Recipe =>
	!("browse" in recipe);

/** Summaries carry no searchable text, so only published recipes can be indexed here. */
function localSearchIndex(
	recipes: readonly BrowseRecipe[],
	servings: ServingChoice,
): RecipeSearchIndex {
	const published = recipes.filter(isPublished);
	if (published.length !== recipes.length)
		throw new Error(
			"Searching recipe summaries needs the release's search index.",
		);
	return buildRecipeSearchIndex(published, servings);
}

/** The collection's recipes matching the state, in seeded order when there is a seed. */
export function filterBrowseRecipes<Browsed extends BrowseRecipe>(
	recipes: readonly Browsed[],
	collection: RecipeType,
	state: BrowseState,
): Browsed[] {
	const { servings } = state.settings;
	const criteria = browseFilterSettings(recipes, collection, state);
	const searched = state.query.trim()
		? searchRecipes(
				recipes,
				state.searchIndex ?? localSearchIndex(recipes, servings),
				state.query,
			)
		: recipes;
	const matches = searched.filter(
		(recipe) =>
			recipe.type === collection && matchesRecipe(recipe, servings, criteria),
	);
	if (!state.seed) return matches;
	// A seed orders every id, so a narrower filter keeps the same relative order.
	const byId = new Map(matches.map((recipe) => [recipe.id, recipe]));
	return orderRecipeIds(
		recipes.map((recipe) => recipe.id),
		state.seed,
	).flatMap((id) => {
		const recipe = byId.get(id);
		return recipe ? [recipe] : [];
	});
}

/** Selected values for server-side native form restoration after a GET. */
export function browseFormValues({
	settings,
	query,
	seed,
}: BrowseState): Record<string, readonly string[]> {
	const values: Record<string, readonly string[]> = {
		browse: ["1"],
		q: [query],
		seed: [seed],
		servings: [String(settings.servings)],
		units: [settings.units],
	};
	for (const key of SELECTIONS) values[key] = settings.filters[key];
	for (const key of FLAGS) values[key] = settings.filters[key] ? ["1"] : [];
	for (const key of APPLIANCE_KEYS)
		values[`appliance.${key}`] = [String(settings.appliancesOnHand[key])];
	return values;
}

/** One page of the collection's matches, clamping the page to those there are (at least one). */
export function paginateBrowseRecipes<Browsed extends BrowseRecipe>(
	recipes: readonly Browsed[],
	collection: RecipeType,
	state: BrowseRequest,
): BrowsePage<Browsed> {
	const matches = filterBrowseRecipes(recipes, collection, state);
	const total = matches.length;
	const page = Math.min(
		Math.max(1, state.page),
		Math.max(1, Math.ceil(total / RECIPE_BATCH_SIZE)),
	);
	return {
		recipes: matches.slice(
			(page - 1) * RECIPE_BATCH_SIZE,
			page * RECIPE_BATCH_SIZE,
		),
		total,
		page,
		nextPage: page * RECIPE_BATCH_SIZE < total ? page + 1 : null,
	};
}
