// Type guards for the recipe vocabulary; the JSON guards are in src/lib/guards.ts.
import { COLLECTION_PATHS } from "./constants.js";
import type { RecipeType } from "./types.js";

export const isRecipeType = (value: unknown): value is RecipeType =>
	typeof value === "string" && Object.hasOwn(COLLECTION_PATHS, value);

const RECIPE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** A recipe id as its URL segment spells it: lowercase words joined by hyphens. */
export const isRecipeId = (value: string): boolean => RECIPE_ID.test(value);
