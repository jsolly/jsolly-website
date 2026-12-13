// Fail-closed shape checks for the three canonical registries. Each schema is
// strict, so a renamed or unexpected field stops the build instead of reaching
// a reader. Validation never transforms: the parsed registry is the original
// JSON value, so exported files keep their key order byte for byte.
// Server and build only: zod stays out of browser bundles.
import { z } from "zod";
import type {
	CanonicalAlternative,
	CanonicalFamilyOption,
	CanonicalIngredient,
	CanonicalLibrary,
	CanonicalRecipe,
	FlowNode,
	FlowOperation,
	MacroProfile,
	MeasurementDecision,
	MeasurementProvenance,
	NutrientDefinition,
	NutritionEstimate,
	NutritionRegistry,
	NutritionRow,
	PublisherNutritionEstimate,
	RowMacros,
	SourceRecipe,
	WeightReference,
	WeightRegistry,
} from "./types.ts";

const text = z.string();
const texts = z.array(text);
const optional = <Schema extends z.ZodType>(schema: Schema) =>
	schema.exactOptional();

const massUnit = z.enum(["g", "oz", "lb"]);
const volumeUnit = z.enum(["ml", "fl oz", "tsp", "tbsp", "cup"]);
const portionUnit = z.enum([
	"count",
	"can",
	"head",
	"bunch",
	"slice",
	"fillet",
	"clove",
	"stalk",
	"spear",
	"strip",
	"cube",
	"packet",
	"stick",
	"lemon",
	"lime",
]);
const measureUnit = z.union([massUnit, volumeUnit, portionUnit]);
const massBasis = z.enum(["edible", "drained", "as-purchased"]);
const macroKey = z.enum([
	"kcal",
	"protein_g",
	"carbs_g",
	"fiber_g",
	"net_carbs_g",
	"erythritol_g",
]);
const nutrientKey = z.enum([
	"fat",
	"saturated_fat",
	"cholesterol",
	"sodium",
	"vitamin_a",
	"vitamin_c",
	"vitamin_d",
	"vitamin_e",
	"vitamin_k",
	"thiamin",
	"riboflavin",
	"niacin",
	"vitamin_b6",
	"folate",
	"vitamin_b12",
	"pantothenic_acid",
	"choline",
	"calcium",
	"iron",
	"magnesium",
	"phosphorus",
	"potassium",
	"zinc",
	"copper",
	"manganese",
	"selenium",
]);

// ingredient-weights.json

const portionObservation = z.strictObject({
	amount: z.number(),
	grams: z.number(),
	portion: text,
});
const weightReference: z.ZodType<WeightReference> = z.strictObject({
	id: text,
	kind: z.enum(["mass", "liquid"]),
	basis: massBasis,
	state: text,
	description: text,
	source: text,
	measures: z.partialRecord(measureUnit, portionObservation),
	volumeInterpolationUnit: optional(volumeUnit),
	gramsPerMl: optional(z.number()),
	displayPortion: optional(
		z.strictObject({
			unit: portionUnit,
			singular: text,
			plural: text,
			prefix: optional(text),
		}),
	),
	fdcId: optional(z.number()),
	nutritionFdcId: optional(z.number()),
	provenance: z.strictObject({
		decision: text,
		evidence: text,
		reviewedOn: text,
		retrieved: optional(text),
		archiveSha256: optional(text),
		nutrition: optional(text),
		contradictoryObservations: optional(
			z.array(
				z.strictObject({
					decision: text,
					grams: z.number(),
					source: text,
					unit: text,
				}),
			),
		),
	}),
});
const weightRegistry: z.ZodType<WeightRegistry> = z.strictObject({
	schemaVersion: z.number(),
	sourceArchive: text,
	sha256: text,
	retrieved: text,
	policy: text,
	references: z.array(weightReference),
});

// recipes.json

const macroProfile: z.ZodType<MacroProfile> = z.strictObject({
	kcal: z.number(),
	protein_g: z.number(),
	carbs_g: z.number(),
	fiber_g: z.number(),
	net_carbs_g: z.number(),
});
const ingredientSnapshot = z.strictObject({
	id: text,
	name: text,
	amount: z.number().nullable(),
	unit: text,
	state: text,
});
const measurementDecision: z.ZodType<MeasurementDecision> = z.strictObject({
	decision: text,
	massBasis,
	reviewedOn: text,
});
const measurementProvenance: z.ZodType<MeasurementProvenance> = z.strictObject({
	decision: text,
	massBasis,
	reviewedOn: text,
	sourceIngredientId: text,
	original: z.strictObject({
		name: text,
		amount: z.number().nullable(),
		unit: text,
		state: text,
		note: optional(text),
	}),
});
const alternative: z.ZodType<CanonicalAlternative> = z.strictObject({
	name: text,
	amount: z.number(),
	unit: measureUnit,
	weightRef: optional(text),
	allergens: optional(texts),
	measurementProvenance: optional(measurementDecision),
});
const ingredient: z.ZodType<CanonicalIngredient> = z.strictObject({
	id: text,
	name: text,
	amount: z.number(),
	unit: measureUnit,
	scale: z.enum(["linear", "fixed", "minimum", "whole-batch"]),
	state: text,
	note: text,
	category: optional(text),
	optional: optional(z.boolean()),
	weightRef: optional(text),
	pinchGrams: optional(z.number()),
	package: optional(
		z.strictObject({
			grams: z.number(),
			label: text,
			drained: optional(z.boolean()),
		}),
	),
	alternatives: optional(z.array(alternative)),
	batchServings: optional(z.number()),
	displayMeasure: optional(text),
	massBasis: optional(text),
	sourceIngredientId: text,
	sourceAmount: optional(z.number().nullable()),
	sourceUnit: optional(text),
	sourceLine: optional(text),
	sourceRawIngredientIndex: optional(z.number()),
	measurementProvenance,
});
const familyOption: z.ZodType<CanonicalFamilyOption> = z.strictObject({
	id: text,
	label: text,
	ingredientId: text,
	ingredientName: text,
	sourceIngredientId: text,
	amount: z.number(),
	unit: measureUnit,
	category: text,
	state: text,
	note: text,
	allergens: texts,
	nutrition: macroProfile,
	weightRef: optional(text),
	measurementProvenance,
});
const flowLeaf = z.strictObject({
	ingredientId: text,
	fraction: optional(z.number()),
	share: optional(z.enum(["pinch", "remainder"])),
});
const flowOperation: z.ZodType<FlowOperation> = z.strictObject({
	action: text,
	equipment: texts,
	children: z.array(z.lazy(() => flowNode)),
});
const flowNode: z.ZodType<FlowNode> = z.union([flowLeaf, flowOperation]);
const estimateFields = {
	method: text,
	estimatedMacroFields: z.array(macroKey),
	ingredientSnapshot: z.array(ingredientSnapshot),
};
const nutritionEstimate: z.ZodType<NutritionEstimate> = z.strictObject({
	...estimateFields,
	publisherBaselineFields: optional(z.array(macroKey)),
	assumptions: optional(texts),
});
const publisherEstimate: z.ZodType<PublisherNutritionEstimate> = z.strictObject(
	{
		...estimateFields,
		publisherBaselineFields: z.array(macroKey),
		assumptions: texts,
	},
);
const sourceRecipe: z.ZodType<SourceRecipe> = z.strictObject({
	url: text,
	resolvedUrl: optional(text),
	author: text,
	sourceIndex: z.number(),
	originalServings: z.number(),
	normalizedServings: optional(z.number()),
	scaleToFour: z.number(),
	prepMinutes: optional(z.number().nullable()),
	sourceYield: optional(z.union([text, texts]).nullable()),
	sourceNutrition: optional(z.record(text, text)),
	nutritionBasis: text,
	nutritionEstimate: publisherEstimate,
	preMeasurementNutritionEstimate: nutritionEstimate,
	preCompleteIngredientNutritionEstimate: optional(publisherEstimate),
	preKetoNutritionEstimate: optional(publisherEstimate),
});
const recipe: z.ZodType<CanonicalRecipe> = z.strictObject({
	id: text,
	key: text,
	type: z.enum(["meal", "smoothie"]),
	title: text,
	summary: text,
	image: z.strictObject({
		src: text,
		width: z.number(),
		height: z.number(),
		alt: text,
		caption: text,
		cardSrc: text,
		cardSrcset: text,
		detailSrcset: text,
		styleVersion: text,
	}),
	proteinType: text,
	starches: texts,
	vegetarian: z.boolean(),
	dumpAndGo: optional(z.boolean()),
	appliance: text,
	appliancesNeeded: texts,
	equipment: texts,
	allergens: texts,
	boosters: texts,
	activeMinutes: z.number().nullable(),
	totalMin: z.number().nullable(),
	totalMax: z.number().nullable(),
	timeVariable: z.boolean(),
	midCookActions: z.number(),
	attentionSummary: text,
	capacity: optional(text),
	timingNote: optional(text),
	estimatedYieldMl: optional(z.number()),
	yieldEstimateNote: optional(text),
	ingredients: z.array(ingredient),
	familyOptions: z.array(familyOption),
	flow: z.strictObject({ prep: texts, root: flowOperation }),
	steps: z.array(z.strictObject({ title: text, text })),
	timeline: z.array(
		z.strictObject({ phase: text, duration: text, attention: text }),
	),
	tips: texts,
	fallback: text.nullable(),
	limitations: texts,
	flavorRationale: text,
	sharedTable: text,
	safety: optional(text),
	sources: z.array(z.strictObject({ title: text, url: text })),
	nutrition: z.strictObject({
		kcal: z.number(),
		protein_g: z.number(),
		carbs_g: z.number(),
		fiber_g: z.number(),
		net_carbs_g: z.number(),
		erythritol_g: optional(z.number()),
	}),
	measurementNutritionBaseline: optional(macroProfile),
	nutritionEstimate: optional(nutritionEstimate),
	sourceRecipe: optional(sourceRecipe),
	ketoAdaptation: optional(
		z.strictObject({
			archive: text,
			reviewedOn: text,
			changes: texts,
			originalNutrition: macroProfile,
		}),
	),
});
const canonicalLibrary: z.ZodType<CanonicalLibrary> = z.strictObject({
	version: z.number(),
	baseServings: z.number(),
	measurementMigration: text,
	ketoMigration: z.strictObject({
		reviewedOn: text,
		archive: text,
		policy: text,
	}),
	recipes: z.array(recipe),
});

// nutrition-data.json

const rowMacros: z.ZodType<RowMacros> = z.strictObject({
	kcal: z.number(),
	protein_g: z.number(),
	carbs_g: z.number(),
	fiber_g: z.number().nullable(),
	erythritol_g: optional(z.number()),
});
const nutrientProfile = z.partialRecord(nutrientKey, z.number().nullable());
const nutritionRow: z.ZodType<NutritionRow> = z.strictObject({
	ingredientId: text,
	grams: z.number(),
	source: text,
	macros: rowMacros,
	nutrients: nutrientProfile,
	omega3RecordedGramsPer100g: optional(z.number()),
	nutrientSources: optional(z.strictObject({ fat: optional(text) })),
	fatReview: optional(
		z.strictObject({
			basis: text,
			source: text,
			reviewedOn: text,
			labelImage: optional(text),
		}),
	),
	food: optional(text),
	description: optional(text),
	fdcId: optional(z.number()),
	macroSource: optional(text),
	ingredientSnapshot: z.strictObject({
		name: optional(text),
		amount: z.number().nullable(),
		unit: text,
		state: text,
	}),
	measurementReconciliation: optional(
		z.strictObject({
			basis: text,
			cookingGrams: z.number(),
			edibleFraction: z.number(),
		}),
	),
	measurementBaseline: optional(
		z.strictObject({
			grams: z.number(),
			macros: z.strictObject({
				kcal: z.number().nullable(),
				protein_g: z.number().nullable(),
				carbs_g: z.number().nullable(),
				fiber_g: z.number().nullable(),
			}),
		}),
	),
	assumedMacroFields: optional(z.array(macroKey)),
	assumedNutrientFields: optional(z.array(nutrientKey)),
	assumption: optional(text),
	components: optional(
		z.array(
			z.strictObject({
				description: text,
				fraction: z.number(),
				source: text,
				macros: rowMacros,
				nutrients: nutrientProfile,
			}),
		),
	),
	carbExclusion: optional(
		z.strictObject({
			nutrient: text,
			gramsPer100g: z.number(),
			basis: text,
			source: text,
			labelImage: text,
		}),
	),
	includedInPublisherBaseline: optional(z.boolean()),
	originalProductSource: optional(text),
	reviewedDataType: optional(text),
	previousProfile: optional(
		z.strictObject({
			source: text,
			description: text,
			macros: rowMacros,
			nutrients: nutrientProfile,
		}),
	),
	sourceReview: optional(
		z.strictObject({
			decision: text,
			recordType: text,
			reviewedOn: text,
			sourceArchive: text,
			archiveSha256: text,
		}),
	),
});
const nutrientDefinition: z.ZodType<NutrientDefinition> = z.strictObject({
	key: nutrientKey,
	label: text,
	unit: text,
	dailyValue: z.number(),
	usdaId: z.number(),
});
const nutritionRegistry: z.ZodType<NutritionRegistry> = z.strictObject({
	method: text,
	measurementMethod: text,
	dailyValueSource: text,
	omega3SourceNote: text,
	sourceArchive: z.strictObject({ url: text, sha256: text }),
	unavailableDailyValues: texts,
	brandSources: z.record(text, text),
	apiRefresh: z.strictObject({
		endpoint: text,
		policy: text,
		retrievedAt: text,
		refreshedRows: z.number(),
		matchedFoodIds: z.array(z.number()),
		skippedRows: z.array(
			z.strictObject({ recipeId: text, food: text, reason: text }),
		),
	}),
	nutrients: z.array(nutrientDefinition),
	recipes: z.record(text, z.array(nutritionRow)),
	familyOptions: z.record(text, z.array(nutritionRow)),
});

function assertShape<Shape>(
	schema: z.ZodType<Shape>,
	value: unknown,
	source: string,
): asserts value is Shape {
	const result = schema.safeParse(value);
	if (!result.success)
		throw new Error(`${source}: ${z.prettifyError(result.error)}`);
}

export function parseCanonicalLibrary(value: unknown): CanonicalLibrary {
	assertShape(canonicalLibrary, value, "recipes.json");
	return value;
}
export function parseWeightRegistry(value: unknown): WeightRegistry {
	assertShape(weightRegistry, value, "ingredient-weights.json");
	return value;
}
export function parseNutritionRegistry(value: unknown): NutritionRegistry {
	assertShape(nutritionRegistry, value, "nutrition-data.json");
	return value;
}
