// The maintenance view of nutrition-data.json and recipes.json that the
// reconcile and refresh tools transform. Each tool clones its input and edits
// the clone, so these types name only the fields the tools read or write, as
// mutable properties; every other field rides along in the clone untouched
// and keeps its place in the written file. The checked registries
// (recipe-schema.server.ts) satisfy them.
import { z } from "zod";
import type { MeasureUnit } from "../types.js";
import { usdaFood } from "./usda.js";

export const MACRO_KEYS = ["kcal", "protein_g", "carbs_g", "fiber_g"] as const;
export type MacroKey = (typeof MACRO_KEYS)[number];
/** Each macro's FoodData Central nutrient and unit. */
export const MACRO_NUTRIENTS: Readonly<
	Record<MacroKey, { readonly usdaId: number; readonly unit: string }>
> = {
	kcal: { usdaId: 1008, unit: "kcal" },
	protein_g: { usdaId: 1003, unit: "g" },
	carbs_g: { usdaId: 1005, unit: "g" },
	fiber_g: { usdaId: 1079, unit: "g" },
};

/** Per-100 g macros a row records; null is unobserved. */
export type RowMacros = Record<MacroKey, number | null> & {
	erythritol_g?: number | undefined;
};
/** A recipe's per-serving macros. */
export type RecipeMacros = Record<MacroKey | "net_carbs_g", number> & {
	erythritol_g?: number | undefined;
};
/** One optional side's macros per diner; null when an input is unobserved. */
export type SideMacros = Record<MacroKey | "net_carbs_g", number | null>;
/** Per-100 g observations by nutrient key; null is unobserved. */
type NutrientAmounts = Partial<Record<string, number | null>>;

export interface NutrientSpec {
	readonly key: string;
	readonly usdaId: number;
	readonly unit: string;
}

/** The canonical inputs a measurement was made from; older row snapshots omit the name. */
export interface IngredientSnapshot {
	readonly name?: string | undefined;
	readonly amount: number | null;
	readonly unit: string;
	readonly state: string;
}

/** One measured food in a recipe's batch, or in one diner's optional side. */
export interface ModelRow {
	ingredientId: string;
	/** Edible grams in the four-serving batch, or per diner for a side. */
	grams: number;
	macros: RowMacros;
	nutrients: NutrientAmounts;
	food?: string | undefined;
	source?: string | undefined;
	description?: string | undefined;
	fdcId?: number | undefined;
	macroSource?: string | undefined;
	nutrientSources?: Partial<Record<string, string>> | undefined;
	assumedMacroFields?: readonly string[] | undefined;
	reviewedDataType?: string | undefined;
	includedInPublisherBaseline?: boolean | undefined;
	omega3RecordedGramsPer100g?: number | undefined;
	ingredientSnapshot?: IngredientSnapshot | undefined;
	measurementBaseline?: { grams: number; macros: RowMacros } | undefined;
	measurementReconciliation?:
		| {
				edibleFraction: number;
				basis: string;
				cookingGrams?: number | undefined;
		  }
		| undefined;
	previousProfile?:
		| {
				source: string | undefined;
				description: string | undefined;
				nutrients: NutrientAmounts;
				macros: RowMacros;
		  }
		| undefined;
}
/** A food's composition, before it is measured into a recipe. */
export type ModelProfile = Omit<ModelRow, "ingredientId" | "grams">;

export interface RefreshReceipt {
	readonly retrievedAt: string;
	readonly endpoint: string;
	readonly matchedFoodIds: readonly number[];
	readonly refreshedRows: number;
	readonly skippedRows: readonly {
		readonly recipeId: string;
		readonly food: string;
		readonly reason: string;
	}[];
	readonly policy: string;
}

/** nutrition-data.json */
export interface NutritionModel {
	nutrients: readonly NutrientSpec[];
	recipes: Record<string, readonly ModelRow[]>;
	familyOptions?: Record<string, readonly ModelRow[]> | undefined;
	method?: string | undefined;
	measurementMethod?: string | undefined;
	apiRefresh?: RefreshReceipt | undefined;
}

export interface ModelIngredient {
	readonly id: string;
	readonly name: string;
	readonly amount: number;
	readonly unit: MeasureUnit;
	readonly state: string;
	readonly weightRef?: string | undefined;
	readonly measurementProvenance?:
		| {
				readonly massBasis: string;
				readonly original?: { readonly name: string } | undefined;
		  }
		| undefined;
}
export interface ModelFamilyOption {
	readonly id: string;
	readonly amount: number;
	readonly unit: MeasureUnit;
	readonly weightRef?: string | undefined;
	nutrition?: Partial<SideMacros> | undefined;
}
export interface ModelEstimate {
	method?: string | undefined;
	estimatedMacroFields?: readonly string[] | undefined;
	publisherBaselineFields?: readonly string[] | undefined;
	ingredientSnapshot?:
		| readonly (IngredientSnapshot & { readonly id: string })[]
		| undefined;
	assumptions?: readonly string[] | undefined;
}
interface ModelSourceRecipe {
	nutritionEstimate: ModelEstimate;
	preMeasurementNutritionEstimate?: ModelEstimate | undefined;
	nutritionBasis?: string | undefined;
}
export interface ModelRecipe {
	readonly id: string;
	readonly ingredients: readonly ModelIngredient[];
	readonly familyOptions: readonly ModelFamilyOption[];
	nutrition: RecipeMacros;
	measurementNutritionBaseline?: RecipeMacros | undefined;
	nutritionEstimate?: ModelEstimate | undefined;
	sourceRecipe?: ModelSourceRecipe | undefined;
}
/** recipes.json */
export interface ModelLibrary {
	readonly baseServings: number;
	readonly recipes: readonly ModelRecipe[];
}

const FDC_SOURCE =
	/^https:\/\/fdc\.nal\.usda\.gov\/food-details\/(?<id>[1-9]\d*)\/nutrients$/u;
/** The FoodData Central record a source URL names, if it names one. */
export function fdcIdOf(source: string | undefined): number | undefined {
	const groups =
		source === undefined ? undefined : FDC_SOURCE.exec(source)?.groups;
	if (groups === undefined) return undefined;
	const { id } = groups;
	return id === undefined ? undefined : Number(id);
}
/** One optional side's macros from its per-100 g macros and grams per diner. */
export function sideMacros(macros: RowMacros, grams: number): SideMacros {
	const scaled = (key: MacroKey) => {
		const per100g = macros[key];
		return per100g !== null && Number.isFinite(per100g)
			? (per100g * grams) / 100
			: null;
	};
	const carbs = scaled("carbs_g");
	const fiber = scaled("fiber_g");
	return {
		kcal: scaled("kcal"),
		protein_g: scaled("protein_g"),
		carbs_g: carbs,
		fiber_g: fiber,
		net_carbs_g:
			carbs !== null && fiber !== null ? Math.max(0, carbs - fiber) : null,
	};
}

const cacheRecord = z.object({ retrievedAt: z.string(), food: usdaFood });
/** A public USDA response the refresh saved: `<fdcId>.json` in the response cache. */
export type CacheRecord = z.output<typeof cacheRecord>;
export const parseCacheRecord = (value: unknown): CacheRecord =>
	cacheRecord.parse(value);
/** A cache file name: one FDC id. */
export const CACHE_FILE = /^\d+\.json$/u;
