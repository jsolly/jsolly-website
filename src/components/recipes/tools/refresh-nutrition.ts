// Maintenance only: refreshes reviewed FDC matches, never searches or rematches
// ingredients. Records missing from the public response cache are fetched
// with the protected key on stdin (docs/recipes.md#usda-api-lookups).
//
//   node --import ./build/ts-sources.ts src/components/recipes/tools/refresh-nutrition.ts --cache /absolute/public-response-cache [--delay-ms 4000]
import { mkdir, realpath } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	parseCanonicalLibrary,
	parseNutritionRegistry,
} from "../recipe-schema.server.js";
import { jsonText, readJson, readOptional, runCli, writeText } from "./cli.js";
import {
	type CacheRecord,
	fdcIdOf,
	MACRO_KEYS,
	MACRO_NUTRIENTS,
	type ModelLibrary,
	type ModelRow,
	type NutritionModel,
	parseCacheRecord,
	type RefreshReceipt,
	sideMacros,
} from "./nutrition-model.js";
import { nutritionBasis, reconcileMacros } from "./reconcile-nutrition.js";
import { fetchFood, type UsdaFood } from "./usda.js";
import { type ObservedFood, observation } from "./usda-observation.js";

const ROOT = new URL("../../../../", import.meta.url);
const NUTRITION = new URL("src/components/recipes/nutrition-data.json", ROOT);
const RECIPES = new URL("src/components/recipes/recipes.json", ROOT);
const USAGE =
	"Usage: node --import ./build/ts-sources.ts src/components/recipes/tools/refresh-nutrition.ts --cache /absolute/public-response-cache [--delay-ms 4000]";
/** USDA's standard quota is 1,000 requests an hour: one every four seconds. */
const DEFAULT_DELAY_MS = 4000;
const MAX_DELAY_MS = 60_000;
const REVIEWED_DATA_TYPES: ReadonlySet<string> = new Set([
	"SR Legacy",
	"Survey (FNDDS)",
]);
const POLICY =
	"Existing reviewed SR Legacy/FNDDS and explicitly reviewed Branded matches and observation sets only; no rematching, new zeros, cooking-retention factors or changes to edible weights. Brand/composite profiles, fortified yeast, assumed macro fields, and omega-3 observations retained; publisher baselines kept only for fields a row does not observe.";

/** The parts of a FoodData Central record a refresh reads. */
type RefreshFood = ObservedFood & Pick<UsdaFood, "dataType">;

interface BaselineChange {
	readonly recipeId: string;
	readonly before: readonly string[];
	readonly after: readonly string[];
}
interface Refreshed {
	readonly nutrition: NutritionModel;
	readonly recipes: ModelLibrary;
	readonly receipt: RefreshReceipt;
	/** Recipes whose macros moved onto or off the publisher baseline, for review. */
	readonly baselineChanges: readonly BaselineChange[];
}

/** Fortified nutritional yeast combines a brand label and USDA minerals. */
const isHybridProfile = (row: ModelRow) => row.food === "yeast";

/** Refreshes one row's existing observation set from its reviewed record. */
function refreshRow(row: ModelRow, food: RefreshFood, model: NutritionModel) {
	// Deliberate omissions (including the sausage proxy's outlier iron) must not
	// be silently reintroduced, and a nutrient from another source stays.
	for (const key of Object.keys(row.nutrients)) {
		const nutrientSource = row.nutrientSources?.[key];
		if (nutrientSource !== undefined && nutrientSource !== row.source) continue;
		const spec = model.nutrients.find((entry) => entry.key === key);
		if (spec === undefined) throw new Error(`Unknown nutrient ${key}`);
		const amount = observation(food, spec.usdaId, spec.unit);
		if (amount !== undefined) row.nutrients[key] = amount;
		// An explicit null already records the gap; anything else stops claiming it.
		else if (row.nutrients[key] !== null) delete row.nutrients[key];
	}
	for (const key of MACRO_KEYS) {
		if (
			row.assumedMacroFields?.includes(key) ||
			(row.macroSource !== undefined && row.macroSource !== row.source)
		)
			continue;
		const { usdaId, unit } = MACRO_NUTRIENTS[key];
		row.macros[key] = observation(food, usdaId, unit) ?? null;
	}
}

/**
 * The models with every reviewed USDA row refreshed from `foods` and every
 * recipe's macros, sides and baseline fields recomputed, plus a receipt of what was refreshed.
 * Brand, composite and hybrid rows are skipped and listed. The inputs are
 * cloned, never changed.
 */
function refreshModels(
	nutrition: NutritionModel,
	recipes: ModelLibrary,
	foods: ReadonlyMap<number, RefreshFood>,
	retrievedAt: string,
): Refreshed {
	const result = structuredClone(nutrition);
	const recipeResult = structuredClone(recipes);
	let refreshedRows = 0;
	const skippedRows: RefreshReceipt["skippedRows"][number][] = [];
	const collections = [
		...Object.entries(result.recipes),
		...Object.entries(result.familyOptions).map(
			([id, rows]) => [`${id}/family`, rows] as const,
		),
	];
	for (const [recipeId, rows] of collections) {
		for (const row of rows) {
			const id = fdcIdOf(row.source);
			if (id === undefined || isHybridProfile(row)) {
				skippedRows.push({
					recipeId,
					food: row.food ?? row.ingredientId,
					reason:
						id === undefined
							? "brand or composite profile"
							: "hybrid brand/USDA profile",
				});
				continue;
			}
			const food = foods.get(id);
			const reviewed =
				row.reviewedDataType === "Branded"
					? food?.dataType === "Branded"
					: food?.dataType !== undefined &&
						REVIEWED_DATA_TYPES.has(food.dataType);
			if (food === undefined || food.fdcId !== id || !reviewed)
				throw new Error(`Missing reviewed SR Legacy/FNDDS record ${id}`);
			refreshRow(row, food, result);
			refreshedRows += 1;
		}
	}
	const baselineChanges: BaselineChange[] = [];
	for (const recipe of recipeResult.recipes) {
		for (const option of recipe.familyOptions) {
			const row = result.familyOptions[recipe.id]?.find(
				({ ingredientId }) => ingredientId === option.id,
			);
			if (row === undefined)
				throw new Error(`Missing family model: ${recipe.id}/${option.id}`);
			option.nutrition = {
				...option.nutrition,
				...sideMacros(row.macros, row.grams),
			};
		}
		const rows = result.recipes[recipe.id];
		if (rows === undefined)
			throw new Error(`Missing nutrition rows: ${recipe.id}`);
		const { nutrition: macros, publisherBaselineFields } = reconcileMacros(
			recipe,
			rows,
			recipeResult.baseServings,
		);
		recipe.nutrition = macros;
		const source = recipe.sourceRecipe;
		const estimate = source?.nutritionEstimate ?? recipe.nutritionEstimate;
		if (estimate === undefined)
			throw new Error(`Missing nutrition estimate: ${recipe.id}`);
		const before = estimate.publisherBaselineFields ?? [];
		if (publisherBaselineFields.join() === before.join()) continue;
		baselineChanges.push({
			recipeId: recipe.id,
			before,
			after: publisherBaselineFields,
		});
		estimate.publisherBaselineFields = publisherBaselineFields;
		// A recipe's own hand-written basis stays.
		if (source?.nutritionBasis === nutritionBasis(before))
			source.nutritionBasis = nutritionBasis(publisherBaselineFields);
	}
	const receipt: RefreshReceipt = {
		retrievedAt,
		endpoint: "https://api.nal.usda.gov/fdc/v1/food/{fdcId}",
		matchedFoodIds: [...foods.keys()].sort((a, b) => a - b),
		refreshedRows,
		skippedRows,
		policy: POLICY,
	};
	result.apiRefresh = receipt;
	return { nutrition: result, recipes: recipeResult, receipt, baselineChanges };
}

interface RefreshOptions {
	readonly cache: string;
	readonly delayMs: number;
}

function refreshOptions(argv: readonly string[]): RefreshOptions {
	const [flag, cache, delayFlag, delayText, ...extra] = argv;
	if (
		flag !== "--cache" ||
		cache === undefined ||
		extra.length > 0 ||
		(delayFlag !== undefined && delayFlag !== "--delay-ms")
	)
		throw new Error(USAGE);
	if (!cache.startsWith("/"))
		throw new Error("Use an absolute cache path outside the repository.");
	if (delayFlag === undefined) return { cache, delayMs: DEFAULT_DELAY_MS };
	const delayMs = Number(delayText);
	if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > MAX_DELAY_MS)
		throw new Error("Delay must be an integer from 0 to 60000 milliseconds.");
	return { cache, delayMs };
}

/** The reviewed USDA record ids of every row, in ascending order. */
const reviewedIds = (nutrition: NutritionModel) =>
	[
		...new Set(
			[
				...Object.values(nutrition.recipes),
				...Object.values(nutrition.familyOptions),
			]
				.flat()
				.filter((row) => !isHybridProfile(row))
				.flatMap((row) => {
					const id = fdcIdOf(row.source);
					return id === undefined ? [] : [id];
				}),
		),
	].sort((a, b) => a - b);

/** Creates the cache directory when needed and returns where it really is, with symlinks resolved. */
async function realDirectory(path: string): Promise<URL> {
	await mkdir(path, { recursive: true });
	return pathToFileURL(`${await realpath(path)}/`);
}

/**
 * `--cache <dir> [--delay-ms <ms>]`: refreshes nutrition-data.json and
 * recipes.json from the reviewed records, fetching only those the cache lacks
 * and reading the key at most once.
 */
await runCli(async (argv): Promise<0> => {
	const { cache, delayMs } = refreshOptions(argv);
	const cacheDirectory = await realDirectory(cache);
	if (cacheDirectory.href.startsWith(ROOT.href))
		throw new Error("Public response cache must be outside the repository.");
	const nutrition = parseNutritionRegistry(await readJson(NUTRITION));
	const recipes = parseCanonicalLibrary(await readJson(RECIPES));
	const ids = reviewedIds(nutrition);
	const records = new Map<number, CacheRecord>();
	for (const id of ids) {
		const file = new URL(`${id}.json`, cacheDirectory);
		// biome-ignore lint/performance/noAwaitInLoops: sequential reads and fetches keep within the hourly quota.
		const cached = await readOptional(file);
		let record: CacheRecord;
		if (cached === null) {
			record = {
				retrievedAt: new Date().toISOString(),
				food: await fetchFood(id),
			};
			await writeText(file, `${JSON.stringify(record)}\n`);
			await pause(delayMs);
		} else record = parseCacheRecord(JSON.parse(cached));
		records.set(id, record);
		console.info(`Reviewed FDC ${id} (${records.size}/${ids.length})`);
	}
	const [retrievedAt] = [...records.values()]
		.map((record) => record.retrievedAt)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	if (retrievedAt === undefined)
		throw new Error("nutrition-data.json names no reviewed FDC record.");
	const foods = new Map([...records].map(([id, { food }]) => [id, food]));
	const refreshed = refreshModels(nutrition, recipes, foods, retrievedAt);
	if (JSON.stringify(nutrition) !== JSON.stringify(refreshed.nutrition))
		await writeText(NUTRITION, jsonText(refreshed.nutrition));
	if (JSON.stringify(recipes) !== JSON.stringify(refreshed.recipes))
		await writeText(RECIPES, jsonText(refreshed.recipes));
	console.info(
		JSON.stringify({
			foods: foods.size,
			refreshedRows: refreshed.receipt.refreshedRows,
			retainedBrandOrCompositeRows: refreshed.receipt.skippedRows.length,
			baselineChanges: refreshed.baselineChanges,
		}),
	);
	return 0;
});
