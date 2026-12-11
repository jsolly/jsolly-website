import {
	applianceChoices,
	BASE_SERVINGS,
	defaultAppliances,
	dietaryLabels,
	nutritionHighlights,
	proteins,
	starchOptions,
} from "./constants.mjs";
import {
	matchesRecipe,
	nutrientFilters,
	smoothieIngredientChoices,
} from "./nutrient-filters.mjs";
import {
	browseFilterSettings,
	filterBrowseRecipes,
	paginateBrowseRecipes,
} from "./recipe-browse.mjs";
import {
	dietaryClass,
	servingNutrition,
	smoothiePortionNutrition,
} from "./recipe-logic.mjs";

/** Explicit card boundary: no ingredients, cooking method or calculation tables. */
export function recipeCardSummary(recipe, servings = BASE_SERVINGS) {
	const dietary = recipe.browse ? null : dietaryClass(recipe);
	const flags = nutrientFilters(recipe, servings);
	if (recipe.browse)
		return {
			...recipe.browse.card,
			nutritionPills: Object.entries(nutritionHighlights)
				.filter(([key]) => flags[key])
				.map(([key, { label, description }]) => ({ key, label, description })),
		};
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
		nutritionPills: Object.entries(nutritionHighlights)
			.filter(([key]) => flags[key])
			.map(([key, { label, description }]) => ({ key, label, description })),
		dietaryPills: [{ key: dietary, label: dietaryLabels[dietary] }],
	};
}

/** Availability describes adding/removing one option under the current collection filters. */
function browseFilterChoices(recipes, collection, state) {
	const collectionRecipes = recipes.filter(
		(recipe) => recipe.type === collection,
	);
	const current = browseFilterSettings(recipes, collection, state);
	const hasMatches = (override) =>
		collectionRecipes.some((recipe) =>
			matchesRecipe(recipe, state.settings.servings, {
				...current,
				...override,
			}),
		);
	const smoothieIngredients = smoothieIngredientChoices(recipes);
	const options = (key, filter, choices) =>
		Object.fromEntries(
			Object.keys(choices).map((value) => {
				const selected = state.settings.filters[key];
				const toggled = selected.includes(value)
					? selected.filter((item) => item !== value)
					: [...selected, value];
				return [value, hasMatches({ [filter]: toggled })];
			}),
		);
	return {
		matchesDefaultInventory: hasMatches({ appliances: defaultAppliances }),
		proteinChoice: options("proteinChoice", "protein", proteins),
		starchChoice: options("starchChoice", "starch", starchOptions),
		ingredientChoice: options(
			"ingredientChoice",
			"ingredients",
			smoothieIngredients,
		),
		flags: {
			vegetarianOnly: hasMatches({ vegetarian: true }),
			dumpAndGo: hasMatches({ dumpAndGo: true }),
			immuneSupport: hasMatches({ immune: true }),
			ironRich: hasMatches({ iron: true }),
			omega3: hasMatches({ omega: true }),
		},
		shownAppliances: Object.keys(applianceChoices).filter((key) =>
			collectionRecipes.some((recipe) => recipe.appliancesNeeded.includes(key)),
		),
		smoothieIngredients,
		collectionHasIron: collectionRecipes.some(
			(recipe) => nutrientFilters(recipe, state.settings.servings).iron,
		),
	};
}

function buildBrowseResult(
	recipes,
	collection,
	state,
	release,
	{ cards, total, page, nextPage },
) {
	return {
		release,
		cards: cards.map((recipe) =>
			recipeCardSummary(recipe, state.settings.servings),
		),
		total,
		page,
		nextPage,
		seed: state.seed,
		filterChoices: browseFilterChoices(recipes, collection, state),
	};
}

export function createBrowsePage(
	recipes,
	collection,
	state,
	release,
	page = state.page ?? 1,
) {
	const result = paginateBrowseRecipes(recipes, collection, { ...state, page });
	return buildBrowseResult(recipes, collection, state, release, {
		cards: result.recipes,
		total: result.total,
		page: result.page,
		nextPage: result.nextPage,
	});
}

/** The cached online library loads all summaries while the view keeps its visible batch. */
export function createBrowseLibraryPage(recipes, collection, state, release) {
	const matches = filterBrowseRecipes(recipes, collection, state);
	return buildBrowseResult(recipes, collection, state, release, {
		cards: matches,
		total: matches.length,
		page: 1,
		nextPage: null,
	});
}
