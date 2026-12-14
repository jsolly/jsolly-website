// Browse results as the library renders them: card summaries for the visible
// recipes and, for every filter control, whether choosing it can still match.
import type { ReleaseId } from "../../lib/release-id.js";
import {
	BASE_SERVINGS,
	defaultAppliances,
	dietaryLabels,
	proteins,
	starchOptions,
} from "./constants.js";
import {
	matchesRecipe,
	nutrientFilters,
	nutritionPills,
	type RecipeCriteria,
	smoothieIngredientChoices,
} from "./nutrient-filters.js";
import {
	type BrowseRequest,
	type BrowseState,
	browseFilterSettings,
	filterBrowseRecipes,
	paginateBrowseRecipes,
} from "./recipe-browse.js";
import {
	dietaryClass,
	servingNutrition,
	smoothiePortionNutrition,
} from "./recipe-logic.js";
import { APPLIANCE_KEYS } from "./recipe-settings.js";
import type {
	ApplianceKey,
	BrowseRecipe,
	CheckFilter,
	RecipeCardSummary,
	RecipeType,
	ServingChoice,
} from "./types.js";

/** For each filter control: whether choosing it would leave any recipe in the collection. */
export interface FilterChoices {
	/** Whether the filters match anything with the default kitchen. */
	readonly matchesDefaultInventory: boolean;
	readonly proteinChoice: Readonly<Record<string, boolean>>;
	readonly starchChoice: Readonly<Record<string, boolean>>;
	readonly ingredientChoice: Readonly<Record<string, boolean>>;
	readonly flags: Readonly<Record<CheckFilter, boolean>>;
	/** The appliances some recipe in the collection needs. */
	readonly shownAppliances: readonly ApplianceKey[];
	readonly smoothieIngredients: Readonly<Record<string, string>>;
	readonly collectionHasIron: boolean;
}
/** One release's browse result: cards for the shown recipes and the controls' availability. */
export interface BrowseResult {
	readonly release: ReleaseId;
	readonly cards: readonly RecipeCardSummary[];
	readonly total: number;
	readonly page: number;
	readonly nextPage: number | null;
	readonly seed: string;
	readonly filterChoices: FilterChoices;
}

/** Explicit card boundary: no ingredients, cooking method or calculation tables. */
export function recipeCardSummary(
	recipe: BrowseRecipe,
	servings: ServingChoice = BASE_SERVINGS,
): RecipeCardSummary {
	const pills = nutritionPills(nutrientFilters(recipe, servings));
	if ("browse" in recipe)
		return { ...recipe.browse.card, nutritionPills: pills };
	const dietary = dietaryClass(recipe);
	return {
		id: recipe.id,
		type: recipe.type,
		title: recipe.title,
		image: recipe.image
			? {
					cardSrc: recipe.image.cardSrc,
					cardSrcset: recipe.image.cardSrcset,
					width: recipe.image.width,
					height: recipe.image.height,
					alt: recipe.image.alt,
				}
			: null,
		activeMinutes: recipe.activeMinutes,
		sourceRecipe: Boolean(recipe.sourceRecipe),
		appliancesNeeded: recipe.appliancesNeeded,
		familyOptions: recipe.familyOptions.map(({ id }) => ({ id })),
		netCarbs: (recipe.type === "smoothie"
			? smoothiePortionNutrition(recipe)
			: servingNutrition(recipe, BASE_SERVINGS)
		).net_carbs_g,
		nutritionPills: pills,
		dietaryPills: [{ key: dietary, label: dietaryLabels[dietary] }],
	};
}

const toggle = (selected: readonly string[], value: string) =>
	selected.includes(value)
		? selected.filter((item) => item !== value)
		: [...selected, value];

/** Availability describes adding/removing one option under the current collection filters. */
function browseFilterChoices(
	recipes: readonly BrowseRecipe[],
	collection: RecipeType,
	{ settings }: BrowseState,
): FilterChoices {
	const collectionRecipes = recipes.filter(
		(recipe) => recipe.type === collection,
	);
	const current = browseFilterSettings(recipes, collection, { settings });
	const hasMatches = (override: Partial<RecipeCriteria>) =>
		collectionRecipes.some((recipe) =>
			matchesRecipe(recipe, settings.servings, { ...current, ...override }),
		);
	const availability = (
		selected: readonly string[],
		choices: Readonly<Record<string, string>>,
		criteria: (toggled: readonly string[]) => Partial<RecipeCriteria>,
	) =>
		Object.fromEntries(
			Object.keys(choices).map((value) => [
				value,
				hasMatches(criteria(toggle(selected, value))),
			]),
		);
	const smoothieIngredients = smoothieIngredientChoices(recipes);
	const { filters } = settings;
	return {
		matchesDefaultInventory: hasMatches({ appliances: defaultAppliances }),
		proteinChoice: availability(filters.proteinChoice, proteins, (protein) => ({
			protein,
		})),
		starchChoice: availability(
			filters.starchChoice,
			starchOptions,
			(starch) => ({
				starch,
			}),
		),
		ingredientChoice: availability(
			filters.ingredientChoice,
			smoothieIngredients,
			(ingredients) => ({ ingredients }),
		),
		flags: {
			vegetarianOnly: hasMatches({ vegetarian: true }),
			dumpAndGo: hasMatches({ dumpAndGo: true }),
			immuneSupport: hasMatches({ immune: true }),
			ironRich: hasMatches({ iron: true }),
			omega3: hasMatches({ omega: true }),
		},
		shownAppliances: APPLIANCE_KEYS.filter((key) =>
			collectionRecipes.some((recipe) => recipe.appliancesNeeded.includes(key)),
		),
		smoothieIngredients,
		collectionHasIron: collectionRecipes.some(
			(recipe) => nutrientFilters(recipe, settings.servings).iron,
		),
	};
}

function browseResult(
	recipes: readonly BrowseRecipe[],
	collection: RecipeType,
	state: BrowseState,
	release: ReleaseId,
	shown: {
		readonly cards: readonly BrowseRecipe[];
		readonly total: number;
		readonly page: number;
		readonly nextPage: number | null;
	},
): BrowseResult {
	return {
		release,
		cards: shown.cards.map((recipe) =>
			recipeCardSummary(recipe, state.settings.servings),
		),
		total: shown.total,
		page: shown.page,
		nextPage: shown.nextPage,
		seed: state.seed,
		filterChoices: browseFilterChoices(recipes, collection, state),
	};
}

/** The requested page of a collection, as the static first page and native browse render it. */
export function createBrowsePage(
	recipes: readonly BrowseRecipe[],
	collection: RecipeType,
	state: BrowseRequest,
	release: ReleaseId,
): BrowseResult {
	const {
		recipes: cards,
		total,
		page,
		nextPage,
	} = paginateBrowseRecipes(recipes, collection, state);
	return browseResult(recipes, collection, state, release, {
		cards,
		total,
		page,
		nextPage,
	});
}

/** The cached online library loads all summaries while the view keeps its visible batch. */
export function createBrowseLibraryPage(
	recipes: readonly BrowseRecipe[],
	collection: RecipeType,
	state: BrowseState,
	release: ReleaseId,
): BrowseResult {
	const matches = filterBrowseRecipes(recipes, collection, state);
	return browseResult(recipes, collection, state, release, {
		cards: matches,
		total: matches.length,
		page: 1,
		nextPage: null,
	});
}
