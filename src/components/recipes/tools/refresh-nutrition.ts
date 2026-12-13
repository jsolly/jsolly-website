// Maintenance only: refreshes reviewed FDC matches, never searches or rematches
// ingredients. Records missing from the public response cache are fetched
// with the protected key on stdin (docs/recipes.md#usda-api-lookups).
//
//   node src/components/recipes/tools/refresh-nutrition.ts --cache /absolute/public-response-cache [--delay-ms 4000]
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { Clock, Timers } from "../../../lib/ports.ts";
import {
	parseCanonicalLibrary,
	parseNutritionRegistry,
} from "../recipe-schema.server.ts";
import {
	type CliIO,
	nodeCliIO,
	nodeClock,
	nodeTimers,
	parseJson,
	readRequired,
	runCli,
} from "./cli.ts";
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
} from "./nutrition-model.ts";
import { reconcileMacros } from "./reconcile-nutrition.ts";
import {
	fetchFood,
	loadUsdaKey,
	type UsdaClient,
	type UsdaFood,
} from "./usda.ts";
import { type ObservedFood, observation } from "./usda-observation.ts";

declare global {
	// ES2026 JSON.parse source text access, which TypeScript's lib does not declare yet.
	interface JSON {
		/** A value JSON.stringify writes as exactly this JSON text. */
		rawJSON(text: string): unknown;
		parse(
			text: string,
			reviver: (
				key: string,
				value: unknown,
				context: { readonly source?: string },
			) => unknown,
		): unknown;
	}
}

const ROOT = new URL("../../../../", import.meta.url);
const NUTRITION = new URL("src/components/recipes/nutrition-data.json", ROOT);
const RECIPES = new URL("src/components/recipes/recipes.json", ROOT);
const USAGE =
	"Usage: node src/components/recipes/tools/refresh-nutrition.ts --cache /absolute/public-response-cache [--delay-ms 4000]";
/** USDA's standard quota is 1,000 requests an hour: one every four seconds. */
const DEFAULT_DELAY_MS = 4000;
const MAX_DELAY_MS = 60_000;
const REVIEWED_DATA_TYPES: ReadonlySet<string> = new Set([
	"SR Legacy",
	"Survey (FNDDS)",
]);
const POLICY =
	"Existing reviewed SR Legacy/FNDDS and explicitly reviewed Branded matches and observation sets only; no rematching, new zeros, cooking-retention factors or changes to edible weights. Brand/composite profiles, fortified yeast, assumed macro fields, omega-3 observations and supported publisher macros retained.";

/** The parts of a FoodData Central record a refresh reads. */
export type RefreshFood = ObservedFood & Pick<UsdaFood, "dataType">;

export interface Refreshed {
	readonly nutrition: NutritionModel;
	readonly recipes: ModelLibrary;
	readonly receipt: RefreshReceipt;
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
 * recipe's macros and sides recomputed, plus a receipt of what was refreshed.
 * Brand, composite and hybrid rows are skipped and listed. The inputs are
 * cloned, never changed.
 */
export function refreshModels(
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
		...Object.entries(result.familyOptions ?? {}).map(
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
	for (const recipe of recipeResult.recipes) {
		for (const option of recipe.familyOptions) {
			const row = result.familyOptions?.[recipe.id]?.find(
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
		recipe.nutrition = reconcileMacros(
			recipe,
			rows,
			recipeResult.baseServings,
		).nutrition;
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
	return { nutrition: result, recipes: recipeResult, receipt };
}

/** A number as the reviver saw it, beside the JSON text that spelled it. */
const sourceNumber = z.object({ number: z.number(), raw: z.string() });
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isList = (value: unknown): value is readonly unknown[] =>
	Array.isArray(value);

/** `item`, with each number that `old` holds at the same place written as `old` spelled it. */
function preserveNumbers(item: unknown, old: unknown): unknown {
	if (typeof item === "number") {
		const spelled = sourceNumber.safeParse(old);
		return spelled.success && spelled.data.number === item
			? JSON.rawJSON(spelled.data.raw)
			: item;
	}
	if (isList(item))
		return item.map((entry, index) =>
			preserveNumbers(entry, isList(old) ? old[index] : undefined),
		);
	if (isRecord(item))
		return Object.fromEntries(
			Object.entries(item).map(([key, entry]) => [
				key,
				preserveNumbers(entry, isRecord(old) ? old[key] : undefined),
			]),
		);
	return item;
}

/** `value` as JSON that keeps the reviewed numeric spellings (0.0 versus 0) of `originalText`. */
function serializePreservingNumbers(
	value: unknown,
	originalText: string,
): string {
	const parsed = parseJson(originalText);
	if (JSON.stringify(parsed) === JSON.stringify(value)) return originalText;
	// A first refresh only appends its receipt: keep every other byte.
	if (
		isRecord(parsed) &&
		isRecord(value) &&
		!Object.hasOwn(parsed, "apiRefresh") &&
		JSON.stringify({ ...parsed, apiRefresh: undefined }) ===
			JSON.stringify({ ...value, apiRefresh: undefined })
	) {
		const { apiRefresh } = value;
		return `${originalText.trimEnd().slice(0, -1).trimEnd()},\n\t"apiRefresh": ${JSON.stringify(apiRefresh, null, "\t").replaceAll("\n", "\n\t")}\n}\n`;
	}
	const original: unknown = JSON.parse(
		originalText,
		(_key, item, { source }) =>
			typeof item === "number" ? { number: item, raw: source } : item,
	);
	return `${JSON.stringify(preserveNumbers(value, original), null, "\t")}\n`;
}

export interface RefreshIO extends CliIO, UsdaClient {
	readonly clock: Clock;
	readonly timers: Timers;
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

const pause = (timers: Timers, delayMs: number) =>
	new Promise<void>((resolve) => {
		timers.after(delayMs, resolve);
	});

/** The reviewed USDA record ids of every row, in ascending order. */
const reviewedIds = (nutrition: NutritionModel) =>
	[
		...new Set(
			[
				...Object.values(nutrition.recipes),
				...Object.values(nutrition.familyOptions ?? {}),
			]
				.flat()
				.filter((row) => !isHybridProfile(row))
				.flatMap((row) => {
					const id = fdcIdOf(row.source);
					return id === undefined ? [] : [id];
				}),
		),
	].sort((a, b) => a - b);

/**
 * `--cache <dir> [--delay-ms <ms>]`: refreshes nutrition-data.json and
 * recipes.json from the reviewed records, fetching only those the cache lacks
 * and reading the key at most once.
 */
export async function main(argv: readonly string[], io: RefreshIO): Promise<0> {
	const { cache, delayMs } = refreshOptions(argv);
	const cacheDirectory = await io.files.realDirectory(pathToFileURL(cache));
	if (cacheDirectory.href.startsWith(ROOT.href))
		throw new Error("Public response cache must be outside the repository.");
	const nutritionText = await readRequired(io.files, NUTRITION);
	const recipeText = await readRequired(io.files, RECIPES);
	const nutrition = parseNutritionRegistry(parseJson(nutritionText));
	const recipes = parseCanonicalLibrary(parseJson(recipeText));
	const ids = reviewedIds(nutrition);
	let key: Promise<string> | undefined;
	const client: UsdaClient = {
		readKey: () => {
			key ??= io.readKey();
			return key;
		},
		fetch: io.fetch,
	};
	const records = new Map<number, CacheRecord>();
	for (const id of ids) {
		const file = new URL(`${id}.json`, cacheDirectory);
		// biome-ignore lint/performance/noAwaitInLoops: sequential reads and fetches keep within the hourly quota.
		const cached = await io.files.read(file);
		let record: CacheRecord;
		if (cached === null) {
			record = {
				retrievedAt: new Date(io.clock.now()).toISOString(),
				food: await fetchFood(id, client),
			};
			await io.files.write(file, `${JSON.stringify(record)}\n`);
			await pause(io.timers, delayMs);
		} else record = parseCacheRecord(parseJson(cached));
		records.set(id, record);
		io.stdout(`Reviewed FDC ${id} (${records.size}/${ids.length})`);
	}
	const [retrievedAt] = [...records.values()]
		.map((record) => record.retrievedAt)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	if (retrievedAt === undefined)
		throw new Error("nutrition-data.json names no reviewed FDC record.");
	const foods = new Map([...records].map(([id, { food }]) => [id, food]));
	const refreshed = refreshModels(nutrition, recipes, foods, retrievedAt);
	await io.files.write(
		NUTRITION,
		serializePreservingNumbers(refreshed.nutrition, nutritionText),
	);
	if (JSON.stringify(recipes) !== JSON.stringify(refreshed.recipes))
		await io.files.write(
			RECIPES,
			serializePreservingNumbers(refreshed.recipes, recipeText),
		);
	io.stdout(
		JSON.stringify({
			foods: foods.size,
			refreshedRows: refreshed.receipt.refreshedRows,
			retainedBrandOrCompositeRows: refreshed.receipt.skippedRows.length,
		}),
	);
	return 0;
}

if (import.meta.main) {
	await runCli(main, {
		...nodeCliIO,
		readKey: () => loadUsdaKey(process.stdin),
		fetch,
		clock: nodeClock,
		timers: nodeTimers,
	});
}
