// Human-operated USDA FoodData Central lookups. The protected API key arrives
// only on stdin, travels only in a request header, and never reaches output,
// an error message or an error cause. Builds and browsers never import this.
//
//   npm run recipes:usda -- search "raw spinach"
//   npm run recipes:usda -- food 168462
import { z } from "zod";
import { type CliIO, nodeCliIO, runCli } from "./cli.ts";

const FINAL_NEWLINE = /\r?\n$/u;
const API_KEY = /^[A-Za-z0-9_-]{16,256}$/u;
const FOOD_ID = /^[1-9][0-9]{0,9}$/u;
/** A 256-byte key plus an optional final CRLF is the entire input. */
const MAX_KEY_INPUT_BYTES = 258;
const MAX_QUERY_LENGTH = 200;
const API = "https://api.nal.usda.gov/fdc/v1/";
const TIMEOUT_MS = 30_000;
const USAGE =
	'Usage: npm run recipes:usda -- search "raw spinach" | food 168462';
const INPUT_ERROR =
	"USDA maintenance requires one protected API key on stdin. John supplies it directly from the named human AWS procedure in docs/recipes.md. No AWS credential provider or agent fallback is available.";
const LOOKUP_ERROR =
	"USDA lookup failed. Check API access, quota, network connectivity, and the stored key; no response body was logged.";

/** The stream a key is read from: the process's stdin in production. */
export interface KeyInput extends AsyncIterable<Uint8Array | string> {
	readonly isTTY?: boolean | undefined;
}

/**
 * Reads one protected API key: a 16–256 character token with an optional
 * final LF or CRLF. A terminal, an oversized or malformed input and a failing
 * stream all raise the same message, which never carries the input.
 */
export async function loadUsdaKey(input: KeyInput): Promise<string> {
	if (input.isTTY) throw new Error(INPUT_ERROR);
	const encoder = new TextEncoder();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for await (const chunk of input) {
			const encoded = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
			bytes += encoded.byteLength;
			if (bytes > MAX_KEY_INPUT_BYTES) throw new Error(INPUT_ERROR);
			chunks.push(encoded);
		}
	} catch {
		// biome-ignore lint/style/useErrorCause: input failures may contain the key.
		throw new Error(INPUT_ERROR);
	}
	const joined = new Uint8Array(bytes);
	let offset = 0;
	for (const chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const key = new TextDecoder().decode(joined).replace(FINAL_NEWLINE, "");
	if (!API_KEY.test(key)) throw new Error(INPUT_ERROR);
	return key;
}

// USDA records keep their own units, missing values and unknown nutrient
// fields; nothing here infers a recipe portion.
const nutrient = z.looseObject({ id: z.number(), unitName: z.string() });
const foodNutrient = z.object({
	nutrient,
	amount: z.number().optional(),
	dataPoints: z.number().optional(),
	derivationCode: z.string().optional(),
});
const foodSummary = z.object({
	fdcId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	description: z.string(),
	dataType: z.string().optional(),
	brandOwner: z.string().optional(),
	brandName: z.string().optional(),
	gtinUpc: z.string().optional(),
});
const foodRecord = foodSummary.extend({
	publicationDate: z.string().optional(),
	servingSize: z.number().optional(),
	servingSizeUnit: z.string().optional(),
	foodNutrients: z.array(foodNutrient),
	foodPortions: z.array(z.looseObject({})).optional(),
});
const searchRecord = z.object({
	totalHits: z.number().int().nonnegative(),
	foods: z.array(foodSummary),
});

/** One FoodData Central record as the lookup publishes it and the refresh caches it. */
export const usdaFood = foodRecord.extend({ sourceUrl: z.string() });

type FoodSummaryRecord = z.output<typeof foodSummary>;
export type UsdaFoodNutrient = z.output<typeof foodNutrient>;
export type UsdaFood = z.output<typeof usdaFood>;
export type UsdaFoodSummary = FoodSummaryRecord & { sourceUrl: string };
export interface UsdaSearch {
	readonly totalHits: number;
	readonly foods: readonly UsdaFoodSummary[];
}

/** The response fields a lookup reads; a fetch `Response` satisfies it. */
export interface UsdaResponse {
	readonly ok: boolean;
	readonly status: number;
	json(): Promise<unknown>;
}
/** The HTTP transport; the global `fetch` in production. */
export type UsdaFetch = (url: URL, init: RequestInit) => Promise<UsdaResponse>;
export interface UsdaClient {
	/** Supplies the protected key; read only after the request is valid. */
	readKey(): Promise<string>;
	readonly fetch: UsdaFetch;
}

/** The public page of a FoodData Central record. */
export const fdcSource = (fdcId: number) =>
	`https://fdc.nal.usda.gov/food-details/${fdcId}/nutrients`;

const summary = (food: FoodSummaryRecord): UsdaFoodSummary => ({
	fdcId: food.fdcId,
	description: food.description,
	dataType: food.dataType,
	brandOwner: food.brandOwner,
	brandName: food.brandName,
	gtinUpc: food.gtinUpc,
	sourceUrl: `https://fdc.nal.usda.gov/food-details/${food.fdcId}/nutrients`,
});

async function request<Result>(
	path: string,
	init: RequestInit,
	publish: (body: unknown) => Result,
	client: UsdaClient,
): Promise<Result> {
	const key = await client.readKey();
	try {
		const response = await client.fetch(new URL(path, API), {
			...init,
			headers: { "X-Api-Key": key, "Content-Type": "application/json" },
			redirect: "error",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!response.ok) throw new Error(`USDA returned HTTP ${response.status}.`);
		const result = publish(await response.json());
		if (JSON.stringify(result).includes(key))
			throw new Error("Credential found in response");
		return result;
	} catch {
		// Do not echo URLs, headers, response bodies, or the fetch error/cause.
		// biome-ignore lint/style/useErrorCause: secret-bearing causes must not escape.
		throw new Error(LOOKUP_ERROR);
	}
}

/** Fetches one FoodData Central record by its FDC id. */
export async function fetchFood(
	fdcId: number,
	client: UsdaClient,
): Promise<UsdaFood> {
	if (!FOOD_ID.test(String(fdcId))) throw new Error(USAGE);
	return await request(
		`food/${fdcId}`,
		{ method: "GET" },
		(body) => {
			const food = foodRecord.parse(body);
			return {
				...summary(food),
				publicationDate: food.publicationDate,
				servingSize: food.servingSize,
				servingSizeUnit: food.servingSizeUnit,
				foodNutrients: food.foodNutrients.map(
					({ nutrient: observed, amount, dataPoints, derivationCode }) => ({
						nutrient: observed,
						amount,
						dataPoints,
						derivationCode,
					}),
				),
				foodPortions: food.foodPortions,
			};
		},
		client,
	);
}

/** Searches FoodData Central for up to 25 candidate records. */
export async function searchFoods(
	query: string,
	client: UsdaClient,
): Promise<UsdaSearch> {
	const trimmed = query.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_QUERY_LENGTH)
		throw new Error(USAGE);
	return await request(
		"foods/search",
		{ method: "POST", body: JSON.stringify({ query: trimmed, pageSize: 25 }) },
		(body) => {
			const result = searchRecord.parse(body);
			return { totalHits: result.totalHits, foods: result.foods.map(summary) };
		},
		client,
	);
}

export interface UsdaIO extends CliIO, UsdaClient {}

/** `food <fdcId>` or `search <words…>`; prints the public record as JSON. */
export async function main(argv: readonly string[], io: UsdaIO): Promise<0> {
	const [command, ...rest] = argv;
	const [id, ...extra] = rest;
	let result: UsdaFood | UsdaSearch;
	if (command === "food" && id !== undefined && extra.length === 0) {
		if (!FOOD_ID.test(id)) throw new Error(USAGE);
		result = await fetchFood(Number(id), io);
	} else if (command === "search" && rest.length > 0) {
		result = await searchFoods(rest.join(" "), io);
	} else throw new Error(USAGE);
	io.stdout(JSON.stringify(result, null, 2));
	return 0;
}

if (import.meta.main) {
	await runCli(main, {
		...nodeCliIO,
		readKey: () => loadUsdaKey(process.stdin),
		fetch,
	});
}
