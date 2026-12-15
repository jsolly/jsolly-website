import { KETO_NET_CARBS_MAX } from "./constants.js";
import type { NutritionSubject } from "./nutrition.js";
import { RecipeLibraryError } from "./recipe-library-error.js";
import { displayNutrition } from "./recipe-logic.js";
import { retiredRecipePath } from "./recipe-url.js";
import type { RecipeNutrition, RecipeType } from "./types.js";

const isObject = (value: unknown): value is object =>
	typeof value === "object" && value !== null;
const finite = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value);

function isKeto(recipe: NutritionSubject): boolean {
	if (retiredRecipePath(recipe.id)) return false;
	const netCarbs = displayNutrition(recipe).net_carbs_g;
	return finite(netCarbs) && netCarbs <= KETO_NET_CARBS_MAX;
}

function savedNutrition(value: unknown): RecipeNutrition | undefined {
	if (
		!isObject(value) ||
		!("kcal" in value) ||
		!("protein_g" in value) ||
		!("carbs_g" in value) ||
		!("fiber_g" in value) ||
		!("net_carbs_g" in value)
	) {
		return undefined;
	}
	const { kcal, protein_g, carbs_g, fiber_g, net_carbs_g } = value;
	const erythritol_g = "erythritol_g" in value ? value.erythritol_g : undefined;
	if (
		!finite(kcal) ||
		!finite(protein_g) ||
		!finite(carbs_g) ||
		!finite(fiber_g) ||
		!finite(net_carbs_g) ||
		(erythritol_g !== undefined && !finite(erythritol_g))
	) {
		return undefined;
	}
	return {
		kcal,
		protein_g,
		carbs_g,
		fiber_g,
		net_carbs_g,
		...(erythritol_g === undefined ? {} : { erythritol_g }),
	};
}

/**
 * The recorded per-portion nutrition of a stored recipe, or undefined for an
 * unknown historical pack format. Base-portion macros come from the recorded
 * nutrition alone, so measured rows are not needed to classify it.
 */
function savedSubject(record: unknown): NutritionSubject | undefined {
	if (!isObject(record) || !("recipe" in record)) return undefined;
	const { recipe } = record;
	if (
		!isObject(recipe) ||
		!("id" in recipe) ||
		!("type" in recipe) ||
		!("nutrition" in recipe) ||
		typeof recipe.id !== "string"
	) {
		return undefined;
	}
	const type: RecipeType | undefined =
		recipe.type === "meal" || recipe.type === "smoothie"
			? recipe.type
			: undefined;
	const nutrition = savedNutrition(recipe.nutrition);
	if (!type || !nutrition) return undefined;
	const subject = { id: recipe.id, type, nutrition, ingredients: [] };
	if (type === "meal") return subject;
	const yieldMl =
		"estimatedYieldMl" in recipe ? recipe.estimatedYieldMl : undefined;
	return finite(yieldMl) && yieldMl > 0
		? { ...subject, estimatedYieldMl: yieldMl }
		: undefined;
}

/** Stored older recipes keep their own nutrition and never inherit a revised label. */
export function isKetoSavedRecipe(record: unknown): boolean {
	const subject = savedSubject(record);
	return subject !== undefined && isKeto(subject);
}

/** Fail the build instead of quietly publishing an incomplete or non-keto dish. */
export function requirePublishedRecipe<
	Published extends NutritionSubject & { readonly sharedTable: string },
>(recipe: Published): Published {
	if (retiredRecipePath(recipe.id)) {
		throw new RecipeLibraryError(
			`Recipe ${recipe.id} is retired and cannot be published`,
		);
	}
	if (!isKeto(recipe)) {
		throw new RecipeLibraryError(
			`Recipe ${recipe.id} does not qualify as keto`,
		);
	}
	if (recipe.sharedTable.trim() === "") {
		throw new RecipeLibraryError(
			`Recipe ${recipe.id} has no shared-table guidance`,
		);
	}
	return recipe;
}

export function retirementMarkdown(recipe: {
	readonly title: string;
	readonly type: RecipeType;
	readonly replacementId: string | null;
}): string {
	const collection = recipe.type === "smoothie" ? "smoothies" : "meals";
	return [
		`# ${recipe.title}`,
		"",
		"This recipe is no longer in the keto collection because its original version exceeds the collection's carbohydrate limit.",
		"",
		"Choose a keto recipe from the links below.",
		"",
		...(recipe.replacementId
			? [
					`[Try a keto alternative](https://www.jsolly.com/recipes/${recipe.replacementId}/).`,
					"",
				]
			: []),
		`[Browse keto ${collection}](https://www.jsolly.com/recipes/${collection}/).`,
		"",
	].join("\n");
}
