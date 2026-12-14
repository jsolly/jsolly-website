// Type guards for the recipe vocabulary; the JSON guards are in src/lib/guards.ts.
import { COLLECTION_PATHS } from "./constants.ts";
import type { RecipeType } from "./types.ts";

export const isRecipeType = (value: unknown): value is RecipeType =>
	typeof value === "string" && Object.hasOwn(COLLECTION_PATHS, value);
