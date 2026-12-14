// Fail-closed shape checks for the three canonical registries. Each schema is
// strict, so a renamed or unexpected field stops the build instead of reaching
// a reader. Validation never transforms (see Check): the parsed registry is the
// original JSON value, so exported files keep their key order byte for byte.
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
} from "./types.js";

/**
 * A schema that only checks: its input and output are the same domain type,
 * so a default, a coercion or a type-changing transform does not compile.
 * Every object below is strict, so nothing is stripped, and none declares a
 * same-type transform or overwrite, the one change this type cannot see.
 */
type Check<Shape> = z.ZodType<Shape, Shape>;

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
const measureUnit = z.enum([
	...massUnit.options,
	...volumeUnit.options,
	...portionUnit.options,
]);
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
	portion: z.string(),
});
const weightReference: Check<WeightReference> = z.strictObject({
	id: z.string(),
	kind: z.enum(["mass", "liquid"]),
	basis: massBasis,
	state: z.string(),
	description: z.string(),
	source: z.string(),
	measures: z.partialRecord(measureUnit, portionObservation),
	volumeInterpolationUnit: volumeUnit.exactOptional(),
	gramsPerMl: z.number().exactOptional(),
	displayPortion: z
		.strictObject({
			unit: portionUnit,
			singular: z.string(),
			plural: z.string(),
			prefix: z.string().exactOptional(),
		})
		.exactOptional(),
	fdcId: z.number().exactOptional(),
	nutritionFdcId: z.number().exactOptional(),
	provenance: z.strictObject({
		decision: z.string(),
		evidence: z.string(),
		reviewedOn: z.string(),
		retrieved: z.string().exactOptional(),
		archiveSha256: z.string().exactOptional(),
		nutrition: z.string().exactOptional(),
		contradictoryObservations: z
			.array(
				z.strictObject({
					decision: z.string(),
					grams: z.number(),
					source: z.string(),
					unit: z.string(),
				}),
			)
			.exactOptional(),
	}),
});
const weightRegistry: Check<WeightRegistry> = z.strictObject({
	schemaVersion: z.number(),
	sourceArchive: z.string(),
	sha256: z.string(),
	retrieved: z.string(),
	policy: z.string(),
	references: z.array(weightReference),
});

// recipes.json

const macroProfile: Check<MacroProfile> = z.strictObject({
	kcal: z.number(),
	protein_g: z.number(),
	carbs_g: z.number(),
	fiber_g: z.number(),
	net_carbs_g: z.number(),
});
const ingredientSnapshot = z.strictObject({
	id: z.string(),
	name: z.string(),
	amount: z.number().nullable(),
	unit: z.string(),
	state: z.string(),
});
const measurementDecision: Check<MeasurementDecision> = z.strictObject({
	decision: z.string(),
	massBasis,
	reviewedOn: z.string(),
});
const measurementProvenance: Check<MeasurementProvenance> = z.strictObject({
	decision: z.string(),
	massBasis,
	reviewedOn: z.string(),
	sourceIngredientId: z.string(),
	original: z.strictObject({
		name: z.string(),
		amount: z.number().nullable(),
		unit: z.string(),
		state: z.string(),
		note: z.string().exactOptional(),
	}),
});
const alternative: Check<CanonicalAlternative> = z.strictObject({
	name: z.string(),
	amount: z.number().positive(),
	unit: measureUnit,
	weightRef: z.string().exactOptional(),
	allergens: z.array(z.string()).exactOptional(),
	measurementProvenance: measurementDecision.exactOptional(),
});
const ingredient: Check<CanonicalIngredient> = z.strictObject({
	id: z.string(),
	name: z.string(),
	amount: z.number().positive(),
	unit: measureUnit,
	scale: z.enum(["linear", "fixed", "minimum", "whole-batch"]),
	state: z.string(),
	note: z.string(),
	category: z.string().exactOptional(),
	optional: z.boolean().exactOptional(),
	weightRef: z.string().exactOptional(),
	pinchGrams: z.number().exactOptional(),
	package: z
		.strictObject({
			grams: z.number(),
			label: z.string(),
			drained: z.boolean().exactOptional(),
		})
		.exactOptional(),
	alternatives: z.array(alternative).exactOptional(),
	batchServings: z.number().exactOptional(),
	displayMeasure: z.string().exactOptional(),
	massBasis: z.string().exactOptional(),
	sourceIngredientId: z.string(),
	sourceAmount: z.number().nullable().exactOptional(),
	sourceUnit: z.string().exactOptional(),
	sourceLine: z.string().exactOptional(),
	sourceRawIngredientIndex: z.number().exactOptional(),
	measurementProvenance,
});
const familyOption: Check<CanonicalFamilyOption> = z.strictObject({
	id: z.string(),
	label: z.string(),
	ingredientId: z.string(),
	ingredientName: z.string(),
	sourceIngredientId: z.string(),
	amount: z.number().positive(),
	unit: measureUnit,
	category: z.string(),
	state: z.string(),
	note: z.string(),
	allergens: z.array(z.string()),
	nutrition: macroProfile,
	weightRef: z.string().exactOptional(),
	measurementProvenance,
});
const flowLeaf = z.strictObject({
	ingredientId: z.string(),
	fraction: z.number().exactOptional(),
	share: z.enum(["pinch", "remainder"]).exactOptional(),
});
const flowOperation: Check<FlowOperation> = z.strictObject({
	action: z.string(),
	equipment: z.array(z.string()),
	children: z.array(z.lazy(() => flowNode)),
});
const flowNode: Check<FlowNode> = z.union([flowLeaf, flowOperation]);
const estimateFields = {
	method: z.string(),
	estimatedMacroFields: z.array(macroKey),
	ingredientSnapshot: z.array(ingredientSnapshot),
};
const nutritionEstimate: Check<NutritionEstimate> = z.strictObject({
	...estimateFields,
	publisherBaselineFields: z.array(macroKey).exactOptional(),
	assumptions: z.array(z.string()).exactOptional(),
});
const publisherEstimate: Check<PublisherNutritionEstimate> = z.strictObject({
	...estimateFields,
	publisherBaselineFields: z.array(macroKey),
	assumptions: z.array(z.string()),
});
const sourceRecipe: Check<SourceRecipe> = z.strictObject({
	url: z.string(),
	resolvedUrl: z.string().exactOptional(),
	author: z.string(),
	sourceIndex: z.number(),
	originalServings: z.number(),
	normalizedServings: z.number().exactOptional(),
	scaleToFour: z.number(),
	prepMinutes: z.number().nullable().exactOptional(),
	sourceYield: z
		.union([z.string(), z.array(z.string())])
		.nullable()
		.exactOptional(),
	sourceNutrition: z.record(z.string(), z.string()).exactOptional(),
	nutritionBasis: z.string(),
	nutritionEstimate: publisherEstimate,
	preMeasurementNutritionEstimate: nutritionEstimate,
	preCompleteIngredientNutritionEstimate: publisherEstimate.exactOptional(),
	preKetoNutritionEstimate: publisherEstimate.exactOptional(),
});
const recipe: Check<CanonicalRecipe> = z.strictObject({
	id: z.string(),
	key: z.string(),
	type: z.enum(["meal", "smoothie"]),
	title: z.string(),
	summary: z.string(),
	image: z.strictObject({
		src: z.string(),
		width: z.number(),
		height: z.number(),
		alt: z.string(),
		caption: z.string(),
		cardSrc: z.string(),
		cardSrcset: z.string(),
		detailSrcset: z.string(),
		styleVersion: z.string(),
	}),
	proteinType: z.string(),
	starches: z.array(z.string()),
	vegetarian: z.boolean(),
	dumpAndGo: z.boolean().exactOptional(),
	appliance: z.string(),
	appliancesNeeded: z.array(z.string()),
	equipment: z.array(z.string()),
	allergens: z.array(z.string()),
	boosters: z.array(z.string()),
	activeMinutes: z.number().nullable(),
	totalMin: z.number().nullable(),
	totalMax: z.number().nullable(),
	timeVariable: z.boolean(),
	midCookActions: z.number(),
	attentionSummary: z.string(),
	capacity: z.string().exactOptional(),
	timingNote: z.string().exactOptional(),
	estimatedYieldMl: z.number().exactOptional(),
	yieldEstimateNote: z.string().exactOptional(),
	ingredients: z.array(ingredient).min(1),
	familyOptions: z.array(familyOption),
	flow: z.strictObject({ prep: z.array(z.string()), root: flowOperation }),
	steps: z
		.array(z.strictObject({ title: z.string(), text: z.string() }))
		.min(1),
	timeline: z.array(
		z.strictObject({
			phase: z.string(),
			duration: z.string(),
			attention: z.string(),
		}),
	),
	tips: z.array(z.string()),
	fallback: z.string().nullable(),
	limitations: z.array(z.string()),
	flavorRationale: z.string(),
	sharedTable: z.string(),
	safety: z.string().exactOptional(),
	sources: z
		.array(z.strictObject({ title: z.string(), url: z.string() }))
		.min(1),
	nutrition: z.strictObject({
		kcal: z.number().positive(),
		protein_g: z.number().nonnegative(),
		carbs_g: z.number().nonnegative(),
		fiber_g: z.number().nonnegative(),
		net_carbs_g: z.number().nonnegative(),
		erythritol_g: z.number().nonnegative().exactOptional(),
	}),
	measurementNutritionBaseline: macroProfile.exactOptional(),
	nutritionEstimate: nutritionEstimate.exactOptional(),
	sourceRecipe: sourceRecipe.exactOptional(),
	ketoAdaptation: z
		.strictObject({
			archive: z.string(),
			reviewedOn: z.string(),
			changes: z.array(z.string()),
			originalNutrition: macroProfile,
		})
		.exactOptional(),
});
const canonicalLibrary: Check<CanonicalLibrary> = z.strictObject({
	version: z.number(),
	baseServings: z.number(),
	measurementMigration: z.string(),
	ketoMigration: z.strictObject({
		reviewedOn: z.string(),
		archive: z.string(),
		policy: z.string(),
	}),
	recipes: z.array(recipe),
});

// nutrition-data.json

const rowMacros: Check<RowMacros> = z.strictObject({
	kcal: z.number(),
	protein_g: z.number(),
	carbs_g: z.number(),
	fiber_g: z.number().nullable(),
	erythritol_g: z.number().exactOptional(),
});
const nutrientProfile = z.partialRecord(nutrientKey, z.number().nullable());
const nutritionRow: Check<NutritionRow> = z.strictObject({
	ingredientId: z.string(),
	grams: z.number().positive(),
	source: z.string().startsWith("https://"),
	macros: rowMacros,
	nutrients: nutrientProfile,
	omega3RecordedGramsPer100g: z.number().exactOptional(),
	nutrientSources: z
		.strictObject({ fat: z.string().exactOptional() })
		.exactOptional(),
	fatReview: z
		.strictObject({
			basis: z.string(),
			source: z.string(),
			reviewedOn: z.string(),
			labelImage: z.string().exactOptional(),
		})
		.exactOptional(),
	food: z.string().exactOptional(),
	description: z.string().exactOptional(),
	fdcId: z.number().exactOptional(),
	macroSource: z.string().exactOptional(),
	ingredientSnapshot: z.strictObject({
		name: z.string().exactOptional(),
		amount: z.number().nullable(),
		unit: z.string(),
		state: z.string(),
	}),
	measurementReconciliation: z
		.strictObject({
			basis: z.string(),
			cookingGrams: z.number(),
			edibleFraction: z.number(),
		})
		.exactOptional(),
	measurementBaseline: z
		.strictObject({
			grams: z.number(),
			macros: z.strictObject({
				kcal: z.number().nullable(),
				protein_g: z.number().nullable(),
				carbs_g: z.number().nullable(),
				fiber_g: z.number().nullable(),
			}),
		})
		.exactOptional(),
	assumedMacroFields: z.array(macroKey).exactOptional(),
	assumedNutrientFields: z.array(nutrientKey).exactOptional(),
	assumption: z.string().exactOptional(),
	components: z
		.array(
			z.strictObject({
				description: z.string(),
				fraction: z.number(),
				source: z.string(),
				macros: rowMacros,
				nutrients: nutrientProfile,
			}),
		)
		.exactOptional(),
	carbExclusion: z
		.strictObject({
			nutrient: z.string(),
			gramsPer100g: z.number(),
			basis: z.string(),
			source: z.string(),
			labelImage: z.string(),
		})
		.exactOptional(),
	includedInPublisherBaseline: z.boolean().exactOptional(),
	originalProductSource: z.string().exactOptional(),
	reviewedDataType: z.string().exactOptional(),
	previousProfile: z
		.strictObject({
			source: z.string(),
			description: z.string(),
			macros: rowMacros,
			nutrients: nutrientProfile,
		})
		.exactOptional(),
	sourceReview: z
		.strictObject({
			decision: z.string(),
			recordType: z.string(),
			reviewedOn: z.string(),
			sourceArchive: z.string(),
			archiveSha256: z.string(),
		})
		.exactOptional(),
});
const nutrientDefinition: Check<NutrientDefinition> = z.strictObject({
	key: nutrientKey,
	label: z.string(),
	unit: z.string(),
	dailyValue: z.number(),
	usdaId: z.number(),
});
const nutritionRegistry: Check<NutritionRegistry> = z.strictObject({
	method: z.string(),
	measurementMethod: z.string(),
	dailyValueSource: z.string(),
	omega3SourceNote: z.string(),
	sourceArchive: z.strictObject({ url: z.string(), sha256: z.string() }),
	unavailableDailyValues: z.array(z.string()),
	brandSources: z.record(z.string(), z.string()),
	apiRefresh: z.strictObject({
		endpoint: z.string(),
		policy: z.string(),
		retrievedAt: z.string(),
		refreshedRows: z.number(),
		matchedFoodIds: z.array(z.number()),
		skippedRows: z.array(
			z.strictObject({
				recipeId: z.string(),
				food: z.string(),
				reason: z.string(),
			}),
		),
	}),
	nutrients: z.array(nutrientDefinition),
	recipes: z.record(z.string(), z.array(nutritionRow)),
	familyOptions: z.record(z.string(), z.array(nutritionRow)),
});

/**
 * One field's location, in the notation zod's prettified message uses:
 * `recipes[0].ingredients[2].unit`. JSON has no symbol keys, so a symbol in
 * a registry path is a broken invariant, not a field to name.
 */
const fieldPath = (path: readonly PropertyKey[]): string =>
	path.reduce<string>((text, key) => {
		if (typeof key === "symbol") {
			throw new TypeError(`A registry path holds a symbol key: ${text}`);
		}
		if (typeof key === "number") return `${text}[${key}]`;
		return text === "" ? key : `${text}.${key}`;
	}, "");

/**
 * The fields one schema issue names: the issue's own path, or, for keys the
 * schema does not allow, each unrecognized key under that path.
 */
const issueFields = (issue: z.core.$ZodIssue): readonly string[] =>
	issue.code === "unrecognized_keys"
		? issue.keys.map((key) => fieldPath([...issue.path, key]))
		: [fieldPath(issue.path)];

/** The canonical registry files, as a RegistryShapeError names them. */
type RegistryFile =
	| "recipes.json"
	| "ingredient-weights.json"
	| "nutrition-data.json";

/**
 * A registry that breaks its schema. Distinct from a RecipeLibraryError, which
 * a well-formed registry raises when its records do not link up.
 */
class RegistryShapeError extends Error {
	override readonly name = "RegistryShapeError";
	/** The registry file that failed. */
	readonly registry: RegistryFile;
	/** Every offending field, in issue order, such as `recipes[0].unit`. */
	readonly fields: readonly string[];

	/**
	 * The message's first line names the registry and every offending field;
	 * zod's own account of each issue follows it.
	 */
	constructor(registry: RegistryFile, error: z.ZodError) {
		const fields = error.issues.flatMap(issueFields);
		super(`${registry}: ${fields.join(", ")}\n${z.prettifyError(error)}`);
		this.registry = registry;
		this.fields = fields;
	}
}

/**
 * Narrows a registry value to its schema's input type, which is exactly what a
 * value that passes is; Check makes that the output type too. The value itself
 * passes through rather than the parsed copy, whose keys follow schema order,
 * so exported files keep the registry's key order byte for byte.
 */
function assertShape<Shape>(
	schema: Check<Shape>,
	value: unknown,
	registry: RegistryFile,
): asserts value is Shape {
	const result = schema.safeParse(value);
	if (!result.success) throw new RegistryShapeError(registry, result.error);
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
