// The static all-recipes catalog and its schema.org ItemList.
import { BASE_SERVINGS, COLLECTION_PATHS } from "./constants.ts";
import type { NutritionSubject } from "./nutrition.ts";
import { servingNutrition, smoothiePortionNutrition } from "./recipe-logic.ts";
import { formatNutrition } from "./recipe-settings.ts";
import type { RecipeType } from "./types.ts";

/** What the catalog reads of a recipe. */
export interface CatalogRecipe extends NutritionSubject {
	readonly title: string;
	readonly activeMinutes: number | null;
	readonly sourceRecipe?: unknown;
}
interface CatalogEntry {
	readonly id: string;
	readonly title: string;
	readonly href: string;
	readonly timeLabel: string;
	readonly time: string;
	readonly netCarbs: string;
}
export interface CatalogCollection {
	readonly type: RecipeType;
	readonly title: string;
	readonly href: string;
	readonly recipes: readonly CatalogEntry[];
}

const COLLECTIONS: readonly {
	readonly type: RecipeType;
	readonly title: string;
}[] = [
	{ type: "meal", title: "Keto meals" },
	{ type: "smoothie", title: "Keto smoothies" },
];

/** The static catalog uses the same base-portion nutrition as library cards. */
export function recipeCatalog(
	recipes: readonly CatalogRecipe[],
): CatalogCollection[] {
	return COLLECTIONS.map(({ type, title }) => ({
		type,
		title,
		href: COLLECTION_PATHS[type],
		recipes: recipes
			.filter((recipe) => recipe.type === type)
			.map((recipe) => ({
				id: recipe.id,
				title: recipe.title,
				href: `/recipes/${recipe.id}/`,
				timeLabel: recipe.sourceRecipe ? "Prep time" : "Active time",
				time:
					recipe.activeMinutes === null
						? "Not provided"
						: `${recipe.activeMinutes} min`,
				netCarbs: formatNutrition(
					(recipe.type === "smoothie"
						? smoothiePortionNutrition(recipe)
						: servingNutrition(recipe, BASE_SERVINGS)
					).net_carbs_g,
					"g",
				),
			})),
	}));
}

export function recipeCatalogItemList(
	collections: readonly CatalogCollection[],
	site: URL,
) {
	return {
		"@context": "https://schema.org",
		"@type": "ItemList",
		"@id": new URL("/recipes/all/#recipes", site).href,
		name: "All keto recipes",
		itemListElement: collections
			.flatMap(({ recipes }) => recipes)
			.map((recipe, index) => ({
				"@type": "ListItem",
				position: index + 1,
				url: new URL(recipe.href, site).href,
			})),
	};
}
