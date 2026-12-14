// Aligns canonical ingredient lists and current nutrition snapshots with the
// first appearance of each ingredient in the cooking flow. Historical evidence
// and independent branch order stay unchanged.
//
//   node --import ./build/ts-sources.ts src/components/recipes/tools/order-ingredients.ts           report drift (exit 1)
//   node --import ./build/ts-sources.ts src/components/recipes/tools/order-ingredients.ts --write   rewrite recipes.json
import { parseCanonicalLibrary } from "../recipe-schema.server.js";
import { validateFlow } from "../trn-logic.js";
import type {
	CanonicalLibrary,
	CanonicalRecipe,
	FlowNode,
	NutritionEstimate,
} from "../types.js";
import {
	type CliDeps,
	type ExitCode,
	jsonText,
	nodeCliDeps,
	readJson,
	runCli,
} from "./cli.js";

const RECIPES = new URL("../recipes.json", import.meta.url);
const USAGE =
	"Usage: node --import ./build/ts-sources.ts src/components/recipes/tools/order-ingredients.ts [--write]";

export interface IngredientOrder {
	readonly library: CanonicalLibrary;
	/** Ids of the recipes whose lists moved, in library order. */
	readonly changed: readonly string[];
}

/** Ingredient ids in the order the cooking flow first names them. */
function flowOrder(node: FlowNode, ids: Set<string>): Set<string> {
	if ("children" in node) {
		for (const child of node.children) flowOrder(child, ids);
	} else ids.add(node.ingredientId);
	return ids;
}

/** Puts `items` in `ids` order, or throws `failure` unless each id names exactly one item. */
function inOrder<Item extends { readonly id: string }>(
	items: readonly Item[],
	ids: ReadonlySet<string>,
	failure: string,
): readonly Item[] {
	const byId = new Map(items.map((item) => [item.id, item]));
	if (byId.size !== items.length || byId.size !== ids.size)
		throw new Error(failure);
	return [...ids].map((id) => {
		const item = byId.get(id);
		if (item === undefined) throw new Error(failure);
		return item;
	});
}

function reorder(recipe: CanonicalRecipe): CanonicalRecipe {
	validateFlow(recipe);
	const ids = flowOrder(recipe.flow.root, new Set());
	const ingredients = inOrder(
		recipe.ingredients,
		ids,
		`Flow and ingredient list disagree: ${recipe.id}`,
	);
	if (
		ingredients.every(
			(ingredient, index) => ingredient === recipe.ingredients[index],
		)
	)
		return recipe;
	// The current estimate's snapshot follows the list; earlier estimates are evidence.
	const reordered = <Estimate extends NutritionEstimate>(
		estimate: Estimate,
	): Estimate => ({
		...estimate,
		ingredientSnapshot: inOrder(
			estimate.ingredientSnapshot,
			ids,
			`Incomplete current nutrition snapshot: ${recipe.id}`,
		),
	});
	const { sourceRecipe, nutritionEstimate } = recipe;
	if (sourceRecipe)
		return {
			...recipe,
			ingredients,
			sourceRecipe: {
				...sourceRecipe,
				nutritionEstimate: reordered(sourceRecipe.nutritionEstimate),
			},
		};
	return nutritionEstimate
		? {
				...recipe,
				ingredients,
				nutritionEstimate: reordered(nutritionEstimate),
			}
		: { ...recipe, ingredients };
}

/** The library with every ingredient list in cooking-flow order. Keys keep their order. */
export function orderIngredients(library: CanonicalLibrary): IngredientOrder {
	const recipes = library.recipes.map(reorder);
	return {
		library: { ...library, recipes },
		changed: recipes.flatMap((recipe, index) =>
			recipe === library.recipes[index] ? [] : [recipe.id],
		),
	};
}

export async function main(
	argv: readonly string[],
	deps: CliDeps,
): Promise<ExitCode> {
	const [mode, ...extra] = argv;
	if ((mode !== undefined && mode !== "--write") || extra.length > 0)
		throw new Error(USAGE);
	const { library, changed } = orderIngredients(
		parseCanonicalLibrary(await readJson(deps.files, RECIPES)),
	);
	if (mode === "--write") {
		await deps.files.write(RECIPES, jsonText(library));
		deps.log.info(`Ordered ingredients in ${changed.length} recipes.`);
		return 0;
	}
	deps.log.info(
		`${changed.length} recipe ingredient lists differ from cooking-flow order.`,
	);
	return changed.length > 0 ? 1 : 0;
}

if (import.meta.main) await runCli(main, nodeCliDeps);
