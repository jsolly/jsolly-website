// Reconciles reviewed nutrient profiles to the measured cooking ingredients.
// The cache holds public USDA responses; this command never fetches or rematches foods.
//
//   node --import ./build/ts-sources.ts src/components/recipes/tools/reconcile-nutrition.ts /absolute/usda-cache /absolute/recipe-output.json
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ingredientGrams } from "../ingredient-units.js";
import {
	parseCanonicalLibrary,
	parseNutritionRegistry,
	parseWeightRegistry,
} from "../recipe-schema.server.js";
import {
	type CliDeps,
	jsonText,
	nodeCliDeps,
	readJson,
	runCli,
} from "./cli.js";
import {
	CACHE_FILE,
	fdcIdOf,
	type IngredientSnapshot,
	MACRO_KEYS,
	MACRO_NUTRIENTS,
	type MacroKey,
	type ModelEstimate,
	type ModelFamilyOption,
	type ModelIngredient,
	type ModelLibrary,
	type ModelProfile,
	type ModelRecipe,
	type ModelRow,
	type NutrientSpec,
	type NutritionModel,
	parseCacheRecord,
	type RecipeMacros,
	sideMacros,
} from "./nutrition-model.js";
import { fdcSource, type UsdaFood } from "./usda.js";
import { observation } from "./usda-observation.js";

const ROOT = new URL("../../../../", import.meta.url);
const NUTRITION = new URL("src/components/recipes/nutrition-data.json", ROOT);
const RECIPES = new URL("src/components/recipes/recipes.json", ROOT);
const WEIGHTS = new URL("src/components/recipes/ingredient-weights.json", ROOT);
const EVIDENCE = new URL(
	"docs/recipes-evidence/nutrition-calculations.json",
	ROOT,
);
const USAGE =
	"Usage: node --import ./build/ts-sources.ts src/components/recipes/tools/reconcile-nutrition.ts /absolute/usda-cache /absolute/recipe-output.json";
const OBSOLETE_ASSUMPTION =
	/g edible food per|unmeasured|to.taste|nutrition only/iu;
/** Omega-3 fatty acids FoodData Central records separately: ALA, EPA and DHA. */
const OMEGA3_NUTRIENTS = [1404, 1278, 1272] as const;
const XANTHAN_SOURCE = "https://www.bobsredmill.com/product/xanthan-gum";
/** Reviewed profiles for spices and herbs named without a weight reference. */
const DEFAULT_PROFILES: ReadonlyMap<string, number> = new Map([
	["crushed chili pepper flakes", 170932],
	["crushed red chili pepper flakes", 170932],
	["red chili pepper flakes", 170932],
	["crushed red pepper flakes", 170932],
	["lemon slices", 167746],
	["cayenne pepper", 170932],
	["ancho chili powder", 170932],
	["red chili powder", 170932],
	["fresh basil", 172232],
	["fresh chopped basil", 172232],
	["chopped fresh basil", 172232],
]);
const ESTIMATE_METHOD =
	"Measured cooking grams, reduced by explicit edible yield where applicable, times observed nutrients per 100 g. All listed measured ingredients, including optional defaults, are included. No cooking-retention factors.";
const MODEL_METHOD =
	"Sum edible gram weights times recorded per-100-g composition, following each cooking ingredient's actual scaling. All listed measured ingredients and optional defaults are included. Reviewed generic profiles and brand labels remain estimates; no cooking-retention factors. Unobserved nutrients remain missing. Publisher nutrition is preserved separately from corrected ingredient estimates.";
const MEASUREMENT_METHOD =
	"Every row links to a cooking ingredientId; grams are edible weights. Scaling follows that ingredient's actual unrounded amount. Missing observations remain missing. measurementBaseline retains the pre-migration contribution for publisher-baseline corrections.";

/** A FoodData Central record's composition per 100 g, as a reviewed profile. */
export interface ObservedProfile extends ModelProfile {
	readonly fdcId: number;
}

/** The record's observations of `nutrients`, its macros and its recorded omega-3s. */
export function observedProfile(
	food: Pick<UsdaFood, "fdcId" | "description" | "foodNutrients">,
	nutrients: readonly NutrientSpec[],
): ObservedProfile {
	const macro = (key: MacroKey) =>
		observation(food, MACRO_NUTRIENTS[key].usdaId, MACRO_NUTRIENTS[key].unit) ??
		null;
	return {
		fdcId: food.fdcId,
		description: food.description,
		source: fdcSource(food.fdcId),
		nutrients: Object.fromEntries(
			nutrients.flatMap(({ key, usdaId, unit }) => {
				const amount = observation(food, usdaId, unit);
				return amount === undefined ? [] : [[key, amount]];
			}),
		),
		macros: {
			kcal: macro("kcal"),
			protein_g: macro("protein_g"),
			carbs_g: macro("carbs_g"),
			fiber_g: macro("fiber_g"),
		},
		omega3RecordedGramsPer100g: OMEGA3_NUTRIENTS.reduce(
			(sum, id) => sum + (observation(food, id, "g") ?? 0),
			0,
		),
		assumedMacroFields: [],
	};
}

const isNumber = (value: number | null): value is number =>
	value !== null && Number.isFinite(value);
const contribution = (per100g: number | null, grams: number) =>
	isNumber(per100g) ? (per100g * grams) / 100 : null;

export interface MacroReconciliation {
	readonly nutrition: RecipeMacros;
	/** Fields that keep the publisher baseline plus observed corrections. */
	readonly publisherBaselineFields: readonly MacroKey[];
}

/**
 * The recipe's per-serving macros from its rows. A field every row observes is
 * their sum; any other keeps the measured publisher baseline plus the observed
 * changes, and fails when an unobserved contribution changed mass.
 */
export function reconcileMacros(
	recipe: Pick<
		ModelRecipe,
		"id" | "nutrition" | "measurementNutritionBaseline"
	>,
	rows: readonly ModelRow[],
	baseServings: number,
): MacroReconciliation {
	const nutrition: RecipeMacros = { ...recipe.nutrition };
	const publisherBaselineFields: MacroKey[] = [];
	for (const key of MACRO_KEYS) {
		const contributions = rows.map((row) =>
			contribution(row.macros[key], row.grams),
		);
		if (contributions.every(isNumber)) {
			nutrition[key] =
				contributions.reduce((sum, grams) => sum + grams, 0) / baseServings;
			continue;
		}
		const baseline = recipe.measurementNutritionBaseline;
		if (baseline === undefined)
			throw new Error(`Missing ${key} observation for ${recipe.id}`);
		let difference = 0;
		for (const row of rows) {
			const prior = row.measurementBaseline;
			if (prior === undefined)
				throw new Error(`Missing ${key} observation for ${recipe.id}`);
			const now = row.macros[key];
			const before = prior.macros[key];
			if (!isNumber(now) || !isNumber(before)) {
				if (Math.abs(row.grams - prior.grams) > 1e-8)
					throw new Error(
						`Unobserved ${key} changed mass: ${recipe.id}/${row.ingredientId}`,
					);
				continue;
			}
			difference += (now * row.grams - before * prior.grams) / 100;
		}
		nutrition[key] = baseline[key] + difference / baseServings;
		publisherBaselineFields.push(key);
	}
	const erythritol =
		rows.reduce(
			(sum, row) => sum + ((row.macros.erythritol_g ?? 0) * row.grams) / 100,
			0,
		) / baseServings;
	if (erythritol > 0) nutrition.erythritol_g = erythritol;
	// Absence is part of this maintenance output contract; a stale field would claim a deduction.
	// biome-ignore lint/performance/noDelete: an undefined value would leave a stale own property.
	else delete nutrition.erythritol_g;
	nutrition.net_carbs_g = Math.max(
		0,
		nutrition.carbs_g - nutrition.fiber_g - erythritol,
	);
	return { nutrition, publisherBaselineFields };
}

/** Where the reviewed profiles and cooking masses come from. */
export interface ReconcileSources {
	/** Cooking grams of one ingredient or one diner's side at its canonical amount. */
	gramsForIngredient(ingredient: ModelIngredient | ModelFamilyOption): number;
	/** The reviewed profile of an ingredient that has no row yet. */
	profileForIngredient(
		ingredient: ModelIngredient,
		recipe: ModelRecipe,
	): ModelProfile | undefined;
	/** A newer reviewed profile that replaces a row's current one. */
	replacementProfile?(
		ingredient: ModelIngredient,
		recipe: ModelRecipe,
		row: ModelRow,
	): ObservedProfile | undefined;
	/** A side's per-100 g profile; when given, every side model is rebuilt. */
	familyProfile?(option: ModelFamilyOption): ModelProfile | undefined;
}

export interface Reconciled {
	readonly nutrition: NutritionModel;
	readonly recipes: ModelLibrary;
}

const snapshot = ({
	name,
	amount,
	unit,
	state,
}: ModelIngredient): IngredientSnapshot => ({ name, amount, unit, state });

/** Rewrites an assumption that names a replaced profile to name its replacement. */
function renameReplacedProfiles(
	assumption: string,
	recipe: ModelRecipe,
	rows: readonly ModelRow[],
): string {
	return rows.reduce((text, row) => {
		const previous = row.previousProfile?.description;
		if (!previous || !row.description) return text;
		const ingredient = recipe.ingredients.find(
			({ id }) => id === row.ingredientId,
		);
		const originalName =
			ingredient?.measurementProvenance?.original?.name ?? ingredient?.name;
		return originalName !== undefined && text.startsWith(`${originalName}:`)
			? text.replace(previous, row.description)
			: text;
	}, assumption);
}

/** The recipe's rows measured at its current ingredients, with any missing row added. */
function measuredRows(
	recipe: ModelRecipe,
	current: readonly ModelRow[],
	sources: ReconcileSources,
): ModelRow[] {
	const ingredientOf = (row: ModelRow) => {
		const ingredient = recipe.ingredients.find(
			({ id }) => id === row.ingredientId,
		);
		if (ingredient === undefined)
			throw new Error(
				`Unlinked nutrition row: ${recipe.id}/${row.ingredientId}`,
			);
		return ingredient;
	};
	const rows = [...current];
	for (const row of rows) {
		const ingredient = ingredientOf(row);
		row.measurementBaseline ??= {
			grams: row.grams,
			macros: structuredClone(row.macros),
		};
		const replacement = sources.replacementProfile?.(ingredient, recipe, row);
		if (replacement && replacement.fdcId !== fdcIdOf(row.source)) {
			row.previousProfile ??= {
				source: row.source,
				description: row.description,
				nutrients: structuredClone(row.nutrients),
				macros: structuredClone(row.macros),
			};
			Object.assign(row, structuredClone(replacement));
			row.macroSource = replacement.source;
		}
	}
	for (const ingredient of recipe.ingredients) {
		if (rows.some((row) => row.ingredientId === ingredient.id)) continue;
		const profile = sources.profileForIngredient(ingredient, recipe);
		if (profile === undefined)
			throw new Error(
				`Missing reviewed nutrient profile: ${recipe.id}/${ingredient.id} (${ingredient.name})`,
			);
		const priorGrams = profile.includedInPublisherBaseline
			? sources.gramsForIngredient(ingredient)
			: 0;
		rows.push({
			...structuredClone(profile),
			food: ingredient.id,
			ingredientId: ingredient.id,
			grams: priorGrams,
			measurementBaseline: {
				grams: priorGrams,
				macros: structuredClone(profile.macros),
			},
		});
	}
	for (const row of rows) {
		const ingredient = ingredientOf(row);
		const cookingGrams = sources.gramsForIngredient(ingredient);
		if (!(Number.isFinite(cookingGrams) && cookingGrams > 0))
			throw new Error(`Invalid cooking mass: ${recipe.id}/${ingredient.id}`);
		if (row.measurementReconciliation === undefined) {
			// Whole-bird/count assumptions and documented bone-in yield survive the
			// cooking mass migration. They never become purchased grams of food.
			const purchased =
				ingredient.measurementProvenance?.massBasis === "as-purchased";
			const edibleFraction = purchased ? row.grams / cookingGrams : 1;
			if (!(edibleFraction > 0 && edibleFraction <= 1))
				throw new Error(`Review edible yield: ${recipe.id}/${ingredient.id}`);
			row.measurementReconciliation = {
				edibleFraction,
				basis: purchased
					? "edible fraction of purchased mass; retained reviewed nutrition yield"
					: "edible cooking mass",
			};
		}
		row.grams = cookingGrams * row.measurementReconciliation.edibleFraction;
		row.measurementReconciliation.cookingGrams = cookingGrams;
		row.ingredientSnapshot = snapshot(ingredient);
	}
	return rows;
}

/** Each side's per-diner model rows, with the side's nutrition recomputed in place. */
function sideRows(
	recipe: ModelRecipe,
	familyProfile: (option: ModelFamilyOption) => ModelProfile | undefined,
	sources: ReconcileSources,
): ModelRow[] {
	return recipe.familyOptions.map((option) => {
		const profile = familyProfile(option);
		const grams = sources.gramsForIngredient(option);
		if (profile === undefined || !Number.isFinite(grams) || grams <= 0)
			throw new Error(`Invalid family model: ${recipe.id}/${option.id}`);
		const row: ModelRow = {
			...structuredClone(profile),
			ingredientId: option.id,
			grams,
		};
		option.nutrition = sideMacros(row.macros, grams);
		return row;
	});
}

/**
 * The nutrition model and recipes with every row measured at its cooking
 * ingredient and every recipe's macros and estimate recomputed. The inputs are
 * cloned, never changed; callers own publishing the results.
 */
export function reconcileNutrition(
	nutrition: NutritionModel,
	recipes: ModelLibrary,
	sources: ReconcileSources,
): Reconciled {
	const result = structuredClone(nutrition);
	const recipeResult = structuredClone(recipes);
	for (const recipe of recipeResult.recipes) {
		const current = result.recipes[recipe.id];
		if (current === undefined)
			throw new Error(`Missing nutrition rows: ${recipe.id}`);
		const rows = measuredRows(recipe, current, sources);
		result.recipes[recipe.id] = rows;
		recipe.measurementNutritionBaseline ??= structuredClone(recipe.nutrition);
		const { nutrition: macros, publisherBaselineFields } = reconcileMacros(
			recipe,
			rows,
			recipes.baseServings,
		);
		recipe.nutrition = macros;
		const estimate: ModelEstimate = {
			method: ESTIMATE_METHOD,
			estimatedMacroFields: [...MACRO_KEYS, "net_carbs_g"],
			publisherBaselineFields,
			ingredientSnapshot: recipe.ingredients.map((ingredient) => ({
				id: ingredient.id,
				...snapshot(ingredient),
			})),
		};
		const source = recipe.sourceRecipe;
		if (source === undefined) {
			recipe.nutritionEstimate = estimate;
			continue;
		}
		source.preMeasurementNutritionEstimate ??= structuredClone(
			source.nutritionEstimate,
		);
		source.nutritionEstimate = {
			...estimate,
			assumptions: (source.preMeasurementNutritionEstimate.assumptions ?? [])
				.filter((assumption) => !OBSOLETE_ASSUMPTION.test(assumption))
				.map((assumption) => renameReplacedProfiles(assumption, recipe, rows)),
		};
		source.nutritionBasis =
			publisherBaselineFields.length > 0
				? "Ingredient-based estimates except fields listed in publisherBaselineFields, which retain the publisher baseline plus observed ingredient corrections. Original publisher nutrition is preserved separately."
				: "Nutrition estimates follow the measured ingredients and recorded edible yields. Original publisher nutrition is preserved separately.";
	}
	const { familyProfile } = sources;
	if (familyProfile) {
		const familyOptions: Record<string, readonly ModelRow[]> = {};
		for (const recipe of recipeResult.recipes) {
			if (recipe.familyOptions.length === 0) continue;
			familyOptions[recipe.id] = sideRows(recipe, familyProfile, sources);
		}
		result.familyOptions = familyOptions;
	}
	result.method = MODEL_METHOD;
	result.measurementMethod = MEASUREMENT_METHOD;
	return { nutrition: result, recipes: recipeResult };
}

/** The reviewed side foods of the original nutrition calculation, by side id. */
const evidenceSchema = z.looseObject({
	addons: z.record(z.string(), z.looseObject({ source: z.string() })),
});

const absoluteDirectory = (path: string) =>
	pathToFileURL(path.endsWith("/") ? path : `${path}/`);

/** `<cache> <output>`: absolute paths to the public USDA cache and the reconciled recipes. */
export async function main(argv: readonly string[], deps: CliDeps): Promise<0> {
	const [cache, output, ...extra] = argv;
	if (
		cache === undefined ||
		output === undefined ||
		extra.length > 0 ||
		!cache.startsWith("/") ||
		!output.startsWith("/")
	)
		throw new Error(USAGE);
	const nutrition = parseNutritionRegistry(
		await readJson(deps.files, NUTRITION),
	);
	const recipes = parseCanonicalLibrary(await readJson(deps.files, RECIPES));
	const registry = parseWeightRegistry(await readJson(deps.files, WEIGHTS));
	const evidence = evidenceSchema.parse(await readJson(deps.files, EVIDENCE));
	const cacheDirectory = absoluteDirectory(cache);
	const names = (await deps.files.list(cacheDirectory)).filter((name) =>
		CACHE_FILE.test(name),
	);
	const records = await Promise.all(
		names.map(async (name) =>
			parseCacheRecord(
				await readJson(deps.files, new URL(name, cacheDirectory)),
			),
		),
	);
	const foods = new Map(records.map(({ food }) => [food.fdcId, food]));
	const profile = (fdcId: number | undefined) => {
		const food = fdcId === undefined ? undefined : foods.get(fdcId);
		return food && observedProfile(food, nutrition.nutrients);
	};
	const referenceOf = (weightRef: string | undefined) =>
		registry.references.find(({ id }) => id === weightRef);
	const defaultProfile = (name: string) =>
		DEFAULT_PROFILES.get(name.toLowerCase());
	const result = reconcileNutrition(nutrition, recipes, {
		gramsForIngredient: (ingredient) => {
			const weightReference = referenceOf(ingredient.weightRef);
			return ingredientGrams({
				...ingredient,
				...(weightReference && { weightReference }),
			});
		},
		replacementProfile: (ingredient) => {
			const selected =
				referenceOf(ingredient.weightRef)?.nutritionFdcId ??
				defaultProfile(ingredient.name);
			if (selected === undefined) return;
			const replacement = profile(selected);
			if (replacement === undefined)
				throw new Error(`Missing reviewed replacement profile: ${selected}`);
			return replacement;
		},
		familyProfile: (option) =>
			profile(fdcIdOf(evidence.addons[option.id]?.source)),
		profileForIngredient: (ingredient) =>
			profile(
				referenceOf(ingredient.weightRef)?.fdcId ??
					defaultProfile(ingredient.name),
			) ??
			(ingredient.id === "xanthan"
				? Object.values(nutrition.recipes)
						.flat()
						.find(({ source }) => source === XANTHAN_SOURCE)
				: undefined),
	});
	if (JSON.stringify(nutrition) !== JSON.stringify(result.nutrition))
		await deps.files.write(NUTRITION, jsonText(result.nutrition));
	await deps.files.write(pathToFileURL(output), jsonText(result.recipes));
	deps.log.info(
		`Reconciled ${result.recipes.recipes.length} recipes; review recipe metadata at ${output}.`,
	);
	return 0;
}

if (import.meta.main) await runCli(main, nodeCliDeps);
