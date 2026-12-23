import { fieldsOf, isString } from "../../lib/guards.js";
import { KETO_NET_CARBS_MAX } from "./constants.js";
import { isRecipeType } from "./guards.js";
import type { NutritionSubject } from "./nutrition.js";
import { RecipeLibraryError } from "./recipe-library-error.js";
import { displayNutrition } from "./recipe-logic.js";
import { retiredRecipePath } from "./recipe-url.js";
import type { RecipeNutrition } from "./types.js";

const finite = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value);

function isKeto(recipe: NutritionSubject): boolean {
	if (retiredRecipePath(recipe.id)) return false;
	const netCarbs = displayNutrition(recipe).net_carbs_g;
	return finite(netCarbs) && netCarbs <= KETO_NET_CARBS_MAX;
}

function savedNutrition(value: unknown): RecipeNutrition | undefined {
	const { kcal, protein_g, carbs_g, fiber_g, net_carbs_g, erythritol_g } =
		fieldsOf(value);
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
	const { recipe } = fieldsOf(record);
	const { id, type, nutrition: recorded, estimatedYieldMl } = fieldsOf(recipe);
	const nutrition = savedNutrition(recorded);
	if (!isString(id) || !isRecipeType(type) || !nutrition) return undefined;
	const subject = { id, type, nutrition, ingredients: [] };
	if (type === "meal") return subject;
	return finite(estimatedYieldMl) && estimatedYieldMl > 0
		? { ...subject, estimatedYieldMl }
		: undefined;
}

/** Stored older recipes keep their own nutrition and never inherit a revised label. */
export function classifySavedRecipe(
	record: unknown,
): "keto" | "excluded" | "unreadable" {
	const subject = savedSubject(record);
	if (subject === undefined) return "unreadable";
	return isKeto(subject) ? "keto" : "excluded";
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
