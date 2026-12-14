// Live check against USDA FoodData Central: the nutrition refresh reads FDC
// records through `npm run recipes:usda`, so this runs that real command
// against the real API and checks that the record it prints still carries the
// reviewed values committed in nutrition-data.json. FDC 168389 (asparagus,
// raw) is SR Legacy, a frozen dataset, so its amounts never change; a
// mismatch means the API or the tool changed how it reports them.
//
// USDA_API_KEY must hold the key (the Third-party APIs workflow passes the
// repository secret). The tool reads it from stdin only, as a person's run does.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "vitest";
import { z } from "zod";
import { MACRO_NUTRIENTS } from "../../src/components/recipes/tools/nutrition-model.ts";
import {
	fdcSource,
	usdaFood,
} from "../../src/components/recipes/tools/usda.ts";
import { observation } from "../../src/components/recipes/tools/usda-observation.ts";
import {
	nutritionData,
	printedJson,
	runUsda,
} from "./third-party-apis.helpers.ts";

const FDC_ID = 168389;

it("A maintainer can fetch the FoodData Central record the nutrition refresh reads", async () => {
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

it("A maintainer can find FoodData Central records by search", () => {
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
