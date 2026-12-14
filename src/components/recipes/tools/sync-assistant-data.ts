// Regenerates the assistant downloads, public/recipes/data/recipe-library.json
// and recipe-library.md, from src/components/recipes/recipes.json. Biome and
// markdownlint skip public/recipes/data, so the committed bytes are exactly
// what this writes.
//
//   npm run recipes:sync    write both files
//   npm run recipes:check   regenerate in memory and fail on drift
import { BASE_SERVINGS } from "../constants.js";
import { loadRecipeLibrary } from "../recipe-data.server.js";
import { documentMarkdown, recipeBundle } from "../recipe-export.js";
import type { Recipe, SettingsInput } from "../types.js";
import { type CliDeps, type ExitCode, nodeCliDeps, runCli } from "./cli.js";

const OUT_DIR = new URL("../../../../public/recipes/data/", import.meta.url);
const SETTINGS: SettingsInput = {
	servings: BASE_SERVINGS,
	units: "us",
	familyDiners: 0,
};
const USAGE =
	"Usage: node --import ./build/ts-sources.ts src/components/recipes/tools/sync-assistant-data.ts [--check]";

/** File name -> content for every generated download, in a fixed order. */
export function generate(
	recipes: readonly Recipe[],
): ReadonlyMap<string, string> {
	const bundle = recipeBundle(recipes, SETTINGS);
	const intro = `# Keto meals & smoothies recipe library\n\n${recipes.length} keto recipes, including household recipes and adaptations from linked publishers. Ingredient quantities use four portions; whole-bird recipes round up to complete batches. Every base meal serving or estimated 8 fl oz smoothie glass has no more than 12.5 g net carbs. Each recipe includes shared-table serving ideas. Optional measured per-person sides default to none and their nutrition is separate. Adaptations have not been kitchen-tested.\n\n`;
	return new Map([
		["recipe-library.json", `${JSON.stringify(bundle, null, 2)}\n`],
		[
			"recipe-library.md",
			intro +
				bundle.recipes
					.map((document) => documentMarkdown(document, 2))
					.join("\n---\n\n"),
		],
	]);
}

/**
 * The names of the `expected` files that `read` finds missing (null) or
 * different, in `expected` order.
 */
export async function drift(
	expected: ReadonlyMap<string, string>,
	read: (name: string) => Promise<string | null>,
): Promise<readonly string[]> {
	const entries = [...expected];
	const current = await Promise.all(entries.map(([name]) => read(name)));
	return entries
		.filter(([, content], index) => current[index] !== content)
		.map(([name]) => name);
}

export async function main(
	argv: readonly string[],
	deps: CliDeps,
): Promise<ExitCode> {
	const [mode, ...extra] = argv;
	if ((mode !== undefined && mode !== "--check") || extra.length > 0)
		throw new Error(USAGE);
	const files = generate(loadRecipeLibrary().recipes);
	if (mode === undefined) {
		await Promise.all(
			[...files].map(([name, content]) =>
				deps.files.write(new URL(name, OUT_DIR), content),
			),
		);
		deps.log.info("✓ Wrote public/recipes/data/recipe-library.{json,md}.");
		return 0;
	}
	const drifted = await drift(files, (name) =>
		deps.files.read(new URL(name, OUT_DIR)),
	);
	if (drifted.length === 0) {
		deps.log.info("✓ public/recipes/data matches recipes.json.");
		return 0;
	}
	for (const name of drifted) {
		deps.log.error(
			`✗ public/recipes/data/${name} is missing or differs from what recipes.json generates.`,
		);
	}
	deps.log.error("Run npm run recipes:sync and commit the result.");
	return 1;
}

if (import.meta.main) await runCli(main, nodeCliDeps);
