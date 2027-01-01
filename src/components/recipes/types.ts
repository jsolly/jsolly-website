// The recipe domain vocabulary: the canonical registries (recipes.json,
// ingredient-weights.json and nutrition-data.json, which recipe-schema.server.ts
// validates) and the published recipe the pure recipe modules consume.
// Type-only and erasable, so Node, Vite and the islands share it.
import type {
	applianceChoices,
	nutritionHighlights,
	SERVING_CHOICES,
} from "./constants.js";

export type RecipeType = "meal" | "smoothie";
export type ServingChoice = (typeof SERVING_CHOICES)[number];
export type UnitPreference = "grams" | "us" | "metric";

/** How an ingredient amount follows the chosen servings (see ingredientAmount). */
export type ScaleMode = "linear" | "fixed" | "minimum" | "whole-batch";
type MassUnit = "g" | "oz" | "lb";
export type VolumeUnit = "ml" | "fl oz" | "tsp" | "tbsp" | "cup";
export type PortionUnit =
	| "count"
	| "can"
	| "head"
	| "bunch"
	| "slice"
	| "fillet"
	| "clove"
	| "stalk"
	| "spear"
	| "strip"
	| "cube"
	| "packet"
	| "stick"
	| "lemon"
	| "lime";
export type MeasureUnit = MassUnit | VolumeUnit | PortionUnit;
type MassBasis = "edible" | "drained" | "as-purchased";

/** The per-serving macros recipes.json records and the four-serving model reconciles. */
type MacroKey =
	"kcal" | "protein_g" | "carbs_g" | "fiber_g" | "net_carbs_g" | "erythritol_g";
export interface MacroProfile {
	readonly kcal: number;
	readonly protein_g: number;
	readonly carbs_g: number;
	readonly fiber_g: number;
	readonly net_carbs_g: number;
}
export interface RecipeNutrition extends MacroProfile {
	readonly erythritol_g?: number;
}

/** The FDA daily-value nutrients nutrition-data.json records per 100 g. */
type NutrientKey =
	| "fat"
	| "saturated_fat"
	| "cholesterol"
	| "sodium"
	| "vitamin_a"
	| "vitamin_c"
	| "vitamin_d"
	| "vitamin_e"
	| "vitamin_k"
	| "thiamin"
	| "riboflavin"
	| "niacin"
	| "vitamin_b6"
	| "folate"
	| "vitamin_b12"
	| "pantothenic_acid"
	| "choline"
	| "calcium"
	| "iron"
	| "magnesium"
	| "phosphorus"
	| "potassium"
	| "zinc"
	| "copper"
	| "manganese"
	| "selenium";
/** Recorded per-100 g observations; a missing or null nutrient is unobserved. */
type NutrientProfile = Readonly<Partial<Record<NutrientKey, number | null>>>;
export interface NutrientDefinition {
	readonly key: NutrientKey;
	readonly label: string;
	readonly unit: string;
	readonly dailyValue: number;
	readonly usdaId: number;
}

// ingredient-weights.json: reviewed cooking-weight identities.

interface PortionObservation {
	readonly amount: number;
	readonly grams: number;
	readonly portion: string;
}
export interface DisplayPortion {
	readonly unit: PortionUnit;
	readonly singular: string;
	readonly plural: string;
	readonly prefix?: string;
}
interface WeightProvenance {
	readonly decision: string;
	readonly evidence: string;
	readonly reviewedOn: string;
	readonly retrieved?: string;
	readonly archiveSha256?: string;
	readonly nutrition?: string;
	readonly contradictoryObservations?: readonly {
		readonly decision: string;
		readonly grams: number;
		readonly source: string;
		readonly unit: string;
	}[];
}
export interface WeightReference {
	readonly id: string;
	readonly kind: "mass" | "liquid";
	readonly basis: MassBasis;
	readonly state: string;
	readonly description: string;
	readonly source: string;
	readonly measures: Readonly<Partial<Record<MeasureUnit, PortionObservation>>>;
	/** The one volume a reference may interpolate other volumes from. */
	readonly volumeInterpolationUnit?: VolumeUnit;
	readonly gramsPerMl?: number;
	readonly displayPortion?: DisplayPortion;
	readonly fdcId?: number;
	readonly nutritionFdcId?: number;
	readonly provenance: WeightProvenance;
}
export interface WeightRegistry {
	readonly schemaVersion: number;
	readonly sourceArchive: string;
	readonly sha256: string;
	readonly retrieved: string;
	readonly policy: string;
	readonly references: readonly WeightReference[];
}

// recipes.json: the canonical recipe records.

interface IngredientSnapshot {
	readonly id: string;
	readonly name: string;
	readonly amount: number | null;
	readonly unit: string;
	readonly state: string;
}
export interface MeasurementDecision {
	readonly decision: string;
	readonly massBasis: MassBasis;
	readonly reviewedOn: string;
}
export interface MeasurementProvenance extends MeasurementDecision {
	readonly sourceIngredientId: string;
	readonly original: {
		readonly name: string;
		readonly amount: number | null;
		readonly unit: string;
		readonly state: string;
		readonly note?: string;
	};
}
export interface CanonicalAlternative {
	readonly name: string;
	readonly amount: number;
	readonly unit: MeasureUnit;
	readonly weightRef?: string;
	readonly allergens?: readonly string[];
	readonly measurementProvenance?: MeasurementDecision;
}
export interface CanonicalIngredient {
	readonly id: string;
	readonly name: string;
	readonly amount: number;
	readonly unit: MeasureUnit;
	readonly scale: ScaleMode;
	readonly state: string;
	readonly note: string;
	readonly category?: string;
	readonly optional?: boolean;
	readonly weightRef?: string;
	/** A measured pinch that a "pinch" flow share takes before the remainder. */
	readonly pinchGrams?: number;
	readonly package?: {
		readonly grams: number;
		readonly label: string;
		readonly drained?: boolean;
	};
	readonly alternatives?: readonly CanonicalAlternative[];
	readonly batchServings?: number;
	readonly displayMeasure?: string;
	readonly massBasis?: string;
	readonly sourceIngredientId: string;
	readonly sourceAmount?: number | null;
	readonly sourceUnit?: string;
	readonly sourceLine?: string;
	readonly sourceRawIngredientIndex?: number;
	readonly measurementProvenance: MeasurementProvenance;
}
/** An optional side, measured per diner and kept out of the base nutrition. */
export interface CanonicalFamilyOption {
	readonly id: string;
	readonly label: string;
	readonly ingredientId: string;
	readonly ingredientName: string;
	readonly sourceIngredientId: string;
	readonly amount: number;
	readonly unit: MeasureUnit;
	readonly category: string;
	readonly state: string;
	readonly note: string;
	readonly allergens: readonly string[];
	readonly nutrition: MacroProfile;
	readonly weightRef?: string;
	readonly measurementProvenance: MeasurementProvenance;
}

/**
 * A keto accompaniment listed on the recipe, separate from `familyOptions`.
 * `familyOptions` stay the optional shared-table starches for other diners.
 * Each side is one person's portion; `nutrition.net_carbs_g` is the carb count.
 */
export interface CanonicalSide {
	readonly id: string;
	readonly name: string;
	readonly notes: string;
	/** Household portion the gram amount comes from. */
	readonly portion: string;
	readonly amount: number;
	readonly unit: "g";
	readonly fdcId: number;
	readonly source: string;
	readonly nutrition: MacroProfile;
}

/** The dressing a cook can have on a recipe's green salad in place of its own. */
export interface CanonicalDressingSwap {
	readonly id: string;
	readonly label: string;
	/** The recipe's summary with this dressing, where its own names the other. */
	readonly summary?: string;
	/** Ingredients only the recipe's own dressing needs. */
	readonly without: readonly string[];
	/** Ingredients this dressing adds, or measures in place of the recipe's. */
	readonly ingredients: readonly CanonicalIngredient[];
	/**
	 * For each of those by id, the ingredient whose nutrition row it takes its
	 * composition from: one in the same unit that a recipe already measures.
	 */
	readonly measuredAs: Readonly<
		Record<string, { readonly recipeId: string; readonly ingredientId: string }>
	>;
	/** The cooking steps this dressing changes, each named by the action it replaces. */
	readonly operations: readonly {
		readonly replaces: string;
		readonly action: string;
		readonly children?: readonly FlowNode[];
	}[];
}
/** The two dressings a recipe's green salad can have: its own and the swap. */
export interface CanonicalDressing {
	readonly id: string;
	readonly label: string;
	readonly swap: CanonicalDressingSwap;
}

/** A Tabular Recipe Notation leaf: one allocation of one ingredient. */
export interface FlowLeaf {
	readonly ingredientId: string;
	readonly fraction?: number;
	readonly share?: "pinch" | "remainder";
}
export interface FlowOperation {
	readonly action: string;
	readonly equipment: readonly string[];
	readonly children: readonly FlowNode[];
}
export type FlowNode = FlowLeaf | FlowOperation;
export interface RecipeFlow {
	readonly prep: readonly string[];
	readonly root: FlowOperation;
}

export interface NutritionEstimate {
	readonly method: string;
	readonly estimatedMacroFields: readonly MacroKey[];
	readonly ingredientSnapshot: readonly IngredientSnapshot[];
	readonly publisherBaselineFields?: readonly MacroKey[];
	readonly assumptions?: readonly string[];
}
export interface PublisherNutritionEstimate extends NutritionEstimate {
	readonly publisherBaselineFields: readonly MacroKey[];
	readonly assumptions: readonly string[];
}
/** The publisher recipe a household adaptation came from. */
export interface SourceRecipe {
	readonly url: string;
	readonly resolvedUrl?: string;
	readonly author: string;
	readonly sourceIndex: number;
	readonly originalServings: number;
	readonly normalizedServings?: number;
	readonly scaleToFour: number;
	readonly prepMinutes?: number | null;
	readonly sourceYield?: string | readonly string[] | null;
	/** The publisher's schema.org NutritionInformation, kept verbatim. */
	readonly sourceNutrition?: Readonly<Record<string, string>>;
	readonly nutritionBasis: string;
	readonly nutritionEstimate: PublisherNutritionEstimate;
	readonly preMeasurementNutritionEstimate: NutritionEstimate;
	readonly preCompleteIngredientNutritionEstimate?: PublisherNutritionEstimate;
	readonly preKetoNutritionEstimate?: PublisherNutritionEstimate;
}
export interface RecipeImage {
	readonly src: string;
	readonly width: number;
	readonly height: number;
	readonly alt: string;
	readonly caption: string;
	readonly cardSrc: string;
	readonly cardSrcset: string;
	readonly detailSrcset: string;
	readonly styleVersion: string;
}
export interface CanonicalRecipe {
	readonly id: string;
	readonly key: string;
	readonly type: RecipeType;
	readonly title: string;
	readonly summary: string;
	readonly image: RecipeImage;
	readonly proteinType: string;
	readonly starches: readonly string[];
	readonly vegetarian: boolean;
	readonly dumpAndGo?: boolean;
	readonly appliance: string;
	readonly appliancesNeeded: readonly ApplianceKey[];
	readonly equipment: readonly string[];
	readonly allergens: readonly string[];
	readonly boosters: readonly string[];
	readonly activeMinutes: number;
	readonly totalMin: number;
	readonly totalMax: number;
	readonly timeVariable: boolean;
	readonly midCookActions: number;
	readonly attentionSummary: string;
	readonly capacity?: string;
	readonly timingNote?: string;
	readonly estimatedYieldMl?: number;
	readonly yieldEstimateNote?: string;
	readonly ingredients: readonly CanonicalIngredient[];
	readonly familyOptions: readonly CanonicalFamilyOption[];
	readonly sides: readonly CanonicalSide[];
	readonly dressing?: CanonicalDressing;
	readonly flow: RecipeFlow;
	readonly steps: readonly { readonly title: string; readonly text: string }[];
	readonly timeline: readonly {
		readonly phase: string;
		readonly duration: string;
		readonly attention: string;
	}[];
	readonly tips: readonly string[];
	readonly fallback: string | null;
	readonly limitations: readonly string[];
	readonly flavorRationale: string;
	readonly sharedTable: string;
	readonly sources: readonly { readonly title: string; readonly url: string }[];
	readonly nutrition: RecipeNutrition;
	readonly measurementNutritionBaseline?: MacroProfile;
	readonly nutritionEstimate?: NutritionEstimate;
	readonly sourceRecipe?: SourceRecipe;
	readonly ketoAdaptation?: {
		readonly archive: string;
		readonly reviewedOn: string;
		readonly changes: readonly string[];
		readonly originalNutrition: MacroProfile;
	};
}
export interface CanonicalLibrary {
	readonly version: number;
	readonly baseServings: number;
	readonly measurementMigration: string;
	readonly ketoMigration: {
		readonly reviewedOn: string;
		readonly archive: string;
		readonly policy: string;
	};
	readonly recipes: readonly CanonicalRecipe[];
}

// nutrition-data.json: measured edible-gram composition rows.

/** Per-100 g macros; a null fiber is unobserved. */
export interface RowMacros {
	readonly kcal: number;
	readonly protein_g: number;
	readonly carbs_g: number;
	readonly fiber_g: number | null;
	readonly erythritol_g?: number;
}
export interface NutritionRow {
	readonly ingredientId: string;
	/** Edible grams in the four-serving batch. */
	readonly grams: number;
	readonly source: string;
	readonly macros: RowMacros;
	readonly nutrients: NutrientProfile;
	readonly omega3RecordedGramsPer100g?: number;
	readonly nutrientSources?: { readonly fat?: string };
	readonly fatReview?: {
		readonly basis: string;
		readonly source: string;
		readonly reviewedOn: string;
		readonly labelImage?: string;
	};
	readonly food?: string;
	readonly description?: string;
	readonly fdcId?: number;
	readonly macroSource?: string;
	readonly ingredientSnapshot: {
		readonly name?: string;
		readonly amount: number | null;
		readonly unit: string;
		readonly state: string;
	};
	readonly measurementReconciliation?: {
		readonly basis: string;
		readonly cookingGrams: number;
		readonly edibleFraction: number;
	};
	readonly measurementBaseline?: {
		readonly grams: number;
		readonly macros: {
			readonly kcal: number | null;
			readonly protein_g: number | null;
			readonly carbs_g: number | null;
			readonly fiber_g: number | null;
		};
	};
	readonly assumedMacroFields?: readonly MacroKey[];
	readonly assumedNutrientFields?: readonly NutrientKey[];
	readonly assumption?: string;
	readonly components?: readonly {
		readonly description: string;
		readonly fraction: number;
		readonly source: string;
		readonly macros: RowMacros;
		readonly nutrients: NutrientProfile;
	}[];
	readonly carbExclusion?: {
		readonly nutrient: string;
		readonly gramsPer100g: number;
		readonly basis: string;
		readonly source: string;
		readonly labelImage: string;
	};
	readonly originalProductSource?: string;
	readonly reviewedDataType?: string;
	readonly previousProfile?: {
		readonly source: string;
		readonly description: string;
		readonly macros: RowMacros;
		readonly nutrients: NutrientProfile;
	};
	readonly sourceReview?: {
		readonly decision: string;
		readonly recordType: string;
		readonly reviewedOn: string;
		readonly sourceArchive: string;
		readonly archiveSha256: string;
	};
}
export interface NutritionRegistry {
	readonly method: string;
	readonly measurementMethod: string;
	readonly dailyValueSource: string;
	readonly omega3SourceNote: string;
	readonly sourceArchive: { readonly url: string; readonly sha256: string };
	readonly unavailableDailyValues: readonly string[];
	readonly brandSources: Readonly<Record<string, string>>;
	readonly apiRefresh: {
		readonly endpoint: string;
		readonly policy: string;
		readonly retrievedAt: string;
		readonly refreshedRows: number;
		readonly matchedFoodIds: readonly number[];
		readonly skippedRows: readonly {
			readonly recipeId: string;
			readonly food: string;
			readonly reason: string;
		}[];
	};
	readonly nutrients: readonly NutrientDefinition[];
	readonly recipes: Readonly<Record<string, readonly NutritionRow[]>>;
	readonly familyOptions: Readonly<Record<string, readonly NutritionRow[]>>;
}

// The published recipe: a canonical record whose weightRef links also carry
// the references they name, with its own nutrition rows attached
// (recipe-context.ts), so browsers need no registry.

interface Alternative extends CanonicalAlternative {
	readonly weightReference?: WeightReference;
}
export interface Ingredient extends Omit<CanonicalIngredient, "alternatives"> {
	readonly weightReference?: WeightReference;
	readonly alternatives?: readonly Alternative[];
}
export interface FamilyOption extends CanonicalFamilyOption {
	readonly weightReference?: WeightReference;
}
export interface Calculation {
	readonly nutrients: readonly NutrientDefinition[];
	readonly rows: readonly NutritionRow[];
	readonly familyRows: readonly NutritionRow[];
}
/** A swap with the rows of the ingredients it changes and the nutrition it gives the recipe. */
interface DressingSwap extends Omit<CanonicalDressingSwap, "ingredients"> {
	readonly ingredients: readonly Ingredient[];
	readonly rows: readonly NutritionRow[];
	readonly nutrition: RecipeNutrition;
}
interface Dressing extends Omit<CanonicalDressing, "swap"> {
	readonly swap: DressingSwap;
}
export interface Recipe
	extends Omit<CanonicalRecipe, "ingredients" | "familyOptions" | "dressing"> {
	readonly ingredients: readonly Ingredient[];
	readonly familyOptions: readonly FamilyOption[];
	readonly dressing?: Dressing;
	readonly calculation: Calculation;
}
export interface RecipeLibrary extends Omit<CanonicalLibrary, "recipes"> {
	readonly recipes: readonly Recipe[];
}

/** The filters that choose ids from a category, any of which a recipe may match. */
export type ChoiceFilter =
	"proteinChoice" | "starchChoice" | "ingredientChoice";
/** The on/off filters a recipe must each satisfy. */
export type CheckFilter = Exclude<keyof RecipeFilters, ChoiceFilter>;

/** The library's filters: chosen ids per category, then on/off nutrition checks. */
export interface RecipeFilters {
	readonly proteinChoice: readonly string[];
	readonly starchChoice: readonly string[];
	readonly ingredientChoice: readonly string[];
	readonly vegetarianOnly: boolean;
	readonly immuneSupport: boolean;
	readonly ironRich: boolean;
	readonly omega3: boolean;
	readonly dumpAndGo: boolean;
}

/** Validated reader settings: servings, optional-side diners and display units. */
export interface RecipeSettings {
	readonly servings: ServingChoice;
	readonly familyDiners: number;
	readonly units: UnitPreference;
}

/**
 * What a recipe's cooking document renders by: validated settings and the
 * chosen optional side, by recipe id ("" or no entry for none).
 */
export interface CookingSettings extends RecipeSettings {
	readonly familyChoice: Readonly<Record<string, string>>;
	/** The dressing a recipe's own link names, "" for none; the page alone reads it. */
	readonly dressing?: string;
}

/** An appliance a recipe can need and a reader can have on hand. */
export type ApplianceKey = keyof typeof applianceChoices;
/** How many of each appliance the reader has on hand. */
export type ApplianceInventory = Readonly<Record<ApplianceKey, number>>;

/** Everything the library saves for a reader (localStorage recipes-settings-v1). */
export interface SavedSettings extends CookingSettings {
	readonly filters: RecipeFilters;
	readonly appliancesOnHand: ApplianceInventory;
}

/** What links and saved settings read of a recipe: its collection and its optional sides. */
export interface RecipeIndexEntry {
	readonly id: string;
	readonly type: RecipeType;
	readonly familyOptions: readonly { readonly id: string }[];
}

/** A nutrition highlight a recipe can earn (constants.ts nutritionHighlights). */
export type NutritionHighlight = keyof typeof nutritionHighlights;
/** Which nutrition highlights a recipe earns at one servings choice. */
export type NutrientFlags = Readonly<Record<NutritionHighlight, boolean>>;
export interface NutritionPill {
	readonly key: NutritionHighlight;
	readonly label: string;
	readonly description: string;
}

/** A library card: no ingredients, cooking method or calculation tables. */
export interface RecipeCardSummary {
	readonly id: string;
	readonly type: RecipeType;
	readonly title: string;
	readonly image: {
		readonly cardSrc: string;
		readonly cardSrcset: string;
		readonly width: number;
		readonly height: number;
		readonly alt: string;
	};
	readonly activeMinutes: number;
	readonly sourceRecipe: boolean;
	readonly appliancesNeeded: readonly ApplianceKey[];
	readonly familyOptions: readonly { readonly id: string }[];
	readonly netCarbs: number | null;
	readonly nutritionPills: readonly NutritionPill[];
}

/**
 * One recipe of a release's summary download: the facets the library filters
 * on, its card, and its nutrition highlights at every servings choice, so
 * browsing never needs the recipe's cooking or nutrition tables.
 */
export interface SummaryRecipe extends RecipeIndexEntry {
	readonly proteinType: string;
	readonly vegetarian: boolean;
	readonly dumpAndGo: boolean;
	readonly starches: readonly string[];
	readonly appliancesNeeded: readonly ApplianceKey[];
	readonly ingredients: readonly {
		readonly id: string;
		readonly name: string;
	}[];
	readonly browse: {
		/** The card, but for its highlights, which follow from `flags`. */
		readonly card: Omit<RecipeCardSummary, "nutritionPills">;
		readonly flags: Readonly<Record<ServingChoice, NutrientFlags>>;
	};
}
/** A recipe the library can browse: published in full, or summarized. */
export type BrowseRecipe = Recipe | SummaryRecipe;

/** The protein and carb filter choices the library offers, each label by id. */
export interface MealFilterOptions {
	readonly proteins: Readonly<Record<string, string>>;
	readonly starches: Readonly<Record<string, string>>;
}
