import assert from "node:assert/strict";
import { it } from "vitest";
import { cookingNotes, ingredientText } from "./cooking-notes.mjs";
import data from "./recipe-data.server.mjs";

const DEVELOPER_PROSE =
	/\b(?:not counted in nutrition|included in this estimate|source suggests|source calls for|source method|source quantity range|explicit adaptation|malformed source|unquantified in source)\b/iu;

it("splits cooking notes cleanly on sentences and semicolons", () => {
	assert.equal(
		cookingNotes("raw; skinless · Slice evenly. Pat dry before searing."),
		"raw · skinless · Slice evenly. · Pat dry before searing.",
	);
});

it("published recipes contain no developer or importer prose in ingredient state or notes", () => {
	const offenders = data.recipes.flatMap((recipe) =>
		recipe.ingredients.flatMap((ingredient) =>
			[ingredient.state, ingredient.note]
				.filter(
					(field) => typeof field === "string" && DEVELOPER_PROSE.test(field),
				)
				.map((field) => `${recipe.id}/${ingredient.id}: ${field}`),
		),
	);
	assert.deepEqual(offenders, []);
});

it("removes organic and conventional production labels without touching conventional oven directions", () => {
	assert.equal(
		ingredientText("Organic conventionally grown baby spinach"),
		"baby spinach",
	);
	assert.equal(
		ingredientText("Bake in a conventional oven until golden"),
		"Bake in a conventional oven until golden",
	);
});
