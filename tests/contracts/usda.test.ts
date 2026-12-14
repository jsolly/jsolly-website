// Live contract with USDA FoodData Central: the nutrition refresh reads FDC
// records through `npm run recipes:usda`, so this runs that real command
// against the real API and checks that the record it prints still carries the
// reviewed values committed in nutrition-data.json. FDC 168389 (asparagus,
// raw) is SR Legacy, a frozen dataset, so its amounts never change; a
// mismatch means the API or the tool changed how it reports them.
//
// USDA_API_KEY must hold the key (the Contracts workflow passes the
// repository secret). The tool reads it from stdin only, as a person's run does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { z } from "zod";
import { MACRO_NUTRIENTS } from "../../src/components/recipes/tools/nutrition-model.ts";
import {
	fdcSource,
	usdaFood,
} from "../../src/components/recipes/tools/usda.ts";
import { observation } from "../../src/components/recipes/tools/usda-observation.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const FDC_ID = 168389;

const nutritionData = z.object({
	nutrients: z.array(
		z.object({ key: z.string(), usdaId: z.number(), unit: z.string() }),
	),
	recipes: z.record(
		z.string(),
		z.array(
			z.looseObject({
				source: z.string(),
				nutrients: z.record(z.string(), z.number().nullable()),
				macros: z.record(z.string(), z.number().nullable()),
				nutrientSources: z.record(z.string(), z.string()).optional(),
				macroSource: z.string().optional(),
				assumedMacroFields: z.array(z.string()).optional(),
			}),
		),
	),
});

function usdaKey(): string {
	const key = process.env.USDA_API_KEY;
	if (!key) {
		throw new Error(
			"USDA_API_KEY is not set: the contract suite needs the USDA FoodData Central key.",
		);
	}
	return key;
}

const TS_SOURCES = fileURLToPath(
	new URL("../../build/ts-sources.ts", import.meta.url),
);
const USDA_TOOL = fileURLToPath(
	new URL("../../src/components/recipes/tools/usda.ts", import.meta.url),
);

interface UsdaRun {
	readonly key: string;
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

/** Runs `npm run recipes:usda -- <args>` with the key on stdin, as a person's run does. */
function runUsda(args: readonly string[]): UsdaRun {
	const key = usdaKey();
	const { status, stdout, stderr } = spawnSync(
		"node",
		["--import", TS_SOURCES, USDA_TOOL, ...args],
		{ cwd: ROOT, input: key, encoding: "utf8", timeout: 45_000 },
	);
	return { key, status, stdout, stderr };
}

/** The run's printed JSON, once it succeeded without printing its key. */
function printedJson({ key, status, stdout, stderr }: UsdaRun): unknown {
	if (stdout.includes(key) || stderr.includes(key))
		throw new Error("the USDA tool printed its key");
	if (status !== 0) throw new Error(`recipes:usda failed: ${stderr}`);
	return JSON.parse(stdout);
}

it("prints the reviewed FoodData Central record the nutrition refresh reads", async () => {
	const food = usdaFood.parse(printedJson(runUsda(["food", String(FDC_ID)])));
	assert.equal(food.fdcId, FDC_ID);
	assert.equal(food.sourceUrl, fdcSource(FDC_ID));

	const data = nutritionData.parse(
		JSON.parse(
			await readFile(
				new URL(
					"../../src/components/recipes/nutrition-data.json",
					import.meta.url,
				),
				"utf8",
			),
		),
	);
	const rows = Object.values(data.recipes)
		.flat()
		.filter((row) => row.source === fdcSource(FDC_ID));
	assert.ok(rows.length > 0, `no committed row reviews FDC ${FDC_ID}`);
	let compared = 0;
	for (const row of rows) {
		for (const [key, committed] of Object.entries(row.nutrients)) {
			const source = row.nutrientSources?.[key];
			if (committed === null || (source !== undefined && source !== row.source))
				continue;
			const spec = data.nutrients.find((entry) => entry.key === key);
			assert.ok(spec, `nutrition-data.json has no nutrient ${key}`);
			assert.equal(observation(food, spec.usdaId, spec.unit), committed, key);
			compared += 1;
		}
		if (row.macroSource !== undefined && row.macroSource !== row.source)
			continue;
		for (const [key, { usdaId, unit }] of Object.entries(MACRO_NUTRIENTS)) {
			const committed = row.macros[key];
			if (committed === null || committed === undefined) continue;
			if (row.assumedMacroFields?.includes(key)) continue;
			assert.equal(observation(food, usdaId, unit), committed, key);
			compared += 1;
		}
	}
	assert.ok(compared > 0, `no reviewed value of FDC ${FDC_ID} was compared`);
});

it("finds FoodData Central records by search", () => {
	const result = z
		.object({
			totalHits: z.number().int().positive(),
			foods: z
				.array(
					z.object({
						fdcId: z.number().int().positive(),
						description: z.string().min(1),
						sourceUrl: z.string(),
					}),
				)
				.min(1),
		})
		.parse(printedJson(runUsda(["search", "raw asparagus"])));
	for (const food of result.foods)
		assert.equal(food.sourceUrl, fdcSource(food.fdcId));
});
