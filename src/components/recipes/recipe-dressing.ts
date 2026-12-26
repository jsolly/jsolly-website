// A green salad's dressing: the recipe's own, or the one a cook can swap it
// for. A swap records only what it changes, so everything else on the page
// stays the recipe's own text.
import type {
	CanonicalDressingSwap,
	FlowNode,
	FlowOperation,
	Recipe,
} from "./types.js";

/** `records` without those `gone`, then with each of `changed` in its own record's place, or last. */
function withRecords<Entry>(
	records: readonly Entry[],
	gone: readonly string[],
	changed: readonly Entry[],
	idOf: (record: Entry) => string,
): readonly Entry[] {
	const byId = new Map(records.map((record) => [idOf(record), record]));
	for (const id of gone) byId.delete(id);
	for (const record of changed) byId.set(idOf(record), record);
	return [...byId.values()];
}

/** The flow with each operation the swap names cooked its way instead. */
function swapOperations(
	node: FlowOperation,
	operations: CanonicalDressingSwap["operations"],
): FlowOperation {
	const swapped = operations.find(({ replaces }) => replaces === node.action);
	const children: readonly FlowNode[] = swapped?.children ?? node.children;
	return {
		...node,
		action: swapped?.action ?? node.action,
		children: children.map((child) =>
			"children" in child ? swapOperations(child, operations) : child,
		),
	};
}

/** The recipe as the dressing `id` makes it; its own dressing, or none, leaves it as it is. */
export function withDressing(recipe: Recipe, id: string | undefined): Recipe {
	const swap = recipe.dressing?.swap;
	if (swap?.id !== id || !swap) return recipe;
	return {
		...recipe,
		summary: swap.summary ?? recipe.summary,
		ingredients: withRecords(
			recipe.ingredients,
			swap.without,
			swap.ingredients,
			(ingredient) => ingredient.id,
		),
		flow: {
			...recipe.flow,
			root: swapOperations(recipe.flow.root, swap.operations),
		},
		nutrition: swap.nutrition,
		calculation: {
			...recipe.calculation,
			rows: withRecords(
				recipe.calculation.rows,
				swap.without,
				swap.rows,
				(row) => row.ingredientId,
			),
		},
	};
}
