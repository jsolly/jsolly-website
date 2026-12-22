import { ingredientText } from "./cooking-notes.js";
import { cookingText } from "./cooking-quantities.js";
import {
	type AlternativeMeasure,
	ingredientGrams,
	ingredientMeasure,
} from "./ingredient-units.js";
import { ingredientAmount } from "./nutrition.js";
import { RecipeLibraryError } from "./recipe-library-error.js";
import { purchaseNote } from "./recipe-logic.js";
import type {
	CookingSettings,
	FamilyOption,
	FlowLeaf,
	FlowNode,
	FlowOperation,
	Ingredient,
	RecipeFlow,
	ServingChoice,
} from "./types.js";

/** The ingredient fields a cooking flow measures, scales and describes. */
type FlowIngredient = Pick<
	Ingredient,
	| "id"
	| "name"
	| "state"
	| "note"
	| "amount"
	| "unit"
	| "scale"
	| "weightReference"
	| "alternatives"
	| "pinchGrams"
	| "package"
>;
type FlowSide = Pick<
	FamilyOption,
	"id" | "ingredientName" | "note" | "amount" | "unit" | "weightReference"
>;
/** What a Tabular Recipe Notation grid reads from a recipe. */
interface FlowSubject {
	readonly id: string;
	readonly flow: RecipeFlow;
	readonly ingredients: readonly FlowIngredient[];
	readonly familyOptions: readonly FlowSide[];
}
interface IngredientCell {
	readonly kind: "ingredient";
	readonly col: number;
	readonly colspan: number;
	readonly rowspan: number;
	readonly text: string;
	readonly name: string;
	readonly state: string;
	readonly alternatives?: readonly AlternativeMeasure[];
	/** Whether the state changes how the ingredient is bought or handled. */
	readonly essentialState: boolean;
}
interface OperationCell {
	readonly kind: "operation";
	readonly col: number;
	readonly colspan: number;
	readonly rowspan: number;
	readonly text: string;
	readonly equipment: readonly string[];
}
export type FlowCell = IngredientCell | OperationCell;
/** A contiguous-row dependency table: one row per leaf, operations spanning their leaves. */
interface FlowGrid {
	readonly prep: readonly string[];
	readonly columns: number;
	readonly rows: readonly (readonly FlowCell[])[];
}
const HTML_SPECIAL = /[&<>"']/gu;
const HTML_ENTITIES: ReadonlyMap<string, string> = new Map([
	["&", "&amp;"],
	["<", "&lt;"],
	[">", "&gt;"],
	['"', "&quot;"],
	["'", "&#39;"],
]);
const ESSENTIAL_STATE =
	/raw|thaw|fully cooked|drain|shelf-stable|package weight|jarred|squeeze-bottle/iu;
const BALANCE_TOLERANCE = 1e-9;

const escapeHtml = (value: string): string =>
	value.replace(
		HTML_SPECIAL,
		(character) => HTML_ENTITIES.get(character) ?? "",
	);
const isOperation = (node: FlowNode): node is FlowOperation =>
	"children" in node;
const fractionOf = (leaf: FlowLeaf): number => leaf.fraction ?? 1;
const sum = (values: readonly number[]): number =>
	values.reduce((total, value) => total + value, 0);

/** Reject incomplete allocation trees instead of silently dropping ingredients from a diagram. */
export function validateFlow(recipe: {
	readonly id: string;
	readonly flow: RecipeFlow;
	readonly ingredients: readonly { readonly id: string }[];
}): void {
	const fault = (rule: string) =>
		new RecipeLibraryError(`Recipe ${recipe.id} ${rule}`);
	if (recipe.flow.root.children.length === 0) {
		throw fault("has no cooking flow");
	}
	const allocations = new Map<string, FlowLeaf[]>();
	function visit(node: FlowNode): void {
		if (isOperation(node)) {
			if (node.action === "" || node.children.length === 0) {
				throw fault("has an empty flow operation");
			}
			node.children.forEach(visit);
			return;
		}
		if (!recipe.ingredients.some(({ id }) => id === node.ingredientId)) {
			throw fault(
				`has a flow step for unknown ingredient ${node.ingredientId}`,
			);
		}
		const leaves = allocations.get(node.ingredientId) ?? [];
		leaves.push(node);
		allocations.set(node.ingredientId, leaves);
		const fraction = fractionOf(node);
		if (!(fraction > 0) || fraction > 1) {
			throw fault(`has an invalid flow fraction of ${node.ingredientId}`);
		}
	}
	visit(recipe.flow.root);
	for (const { id } of recipe.ingredients) {
		const leaves = allocations.get(id);
		if (!leaves) throw fault(`has no flow step for ingredient ${id}`);
		if (leaves.some(({ share }) => share)) {
			const remainders = leaves.filter(({ share }) => share === "remainder");
			if (
				leaves.filter(({ share }) => share === "pinch").length !== 1 ||
				leaves.some(({ share }) => !share) ||
				Math.abs(sum(remainders.map(fractionOf)) - 1) > BALANCE_TOLERANCE
			) {
				throw fault(
					`does not divide ingredient ${id} into one pinch and its remainder`,
				);
			}
		} else if (Math.abs(sum(leaves.map(fractionOf)) - 1) > BALANCE_TOLERANCE) {
			throw fault(`does not allocate all of ingredient ${id} in its flow`);
		}
	}
}

/** A measured pinch is fixed; remainder branches divide the actual amount left. */
function allocationAmount(
	ingredient: FlowIngredient,
	leaf: FlowLeaf,
	servings: ServingChoice,
): number {
	const total = ingredientAmount(ingredient, servings);
	if (!leaf.share) return total * fractionOf(leaf);
	const grams = ingredientGrams(ingredient, total);
	const { pinchGrams } = ingredient;
	if (pinchGrams === undefined || !(pinchGrams > 0 && pinchGrams < grams)) {
		throw new Error(`Invalid measured pinch: ${ingredient.id}`);
	}
	const pinch = (total * pinchGrams) / grams;
	return leaf.share === "pinch" ? pinch : (total - pinch) * fractionOf(leaf);
}

/** Merge each operation whose only child is an operation into one step. */
function compact(node: FlowOperation): FlowOperation {
	const children = node.children.map((child) =>
		isOperation(child) ? compact(child) : child,
	);
	const [only] = children;
	if (children.length === 1 && only && isOperation(only)) {
		return {
			action: `${only.action} Then: ${node.action}`,
			equipment: [...new Set([...only.equipment, ...node.equipment])],
			children: only.children,
		};
	}
	return { ...node, children };
}

/** Columns an operation spans to its right: leaves are depth 0. */
const depthOf = (node: FlowNode): number =>
	isOperation(node) ? 1 + Math.max(...node.children.map(depthOf)) : 0;

/** Compute a contiguous-row dependency graph. Children extend to their consuming column. */
export function flowGrid(
	recipe: FlowSubject,
	settings: CookingSettings,
): FlowGrid {
	const { servings, familyDiners } = settings;
	const text = (value: string) => cookingText(recipe, value, settings);

	function ingredientCell(leaf: FlowLeaf, colspan: number): IngredientCell {
		const ingredient = recipe.ingredients.find(
			({ id }) => id === leaf.ingredientId,
		);
		if (!ingredient) {
			throw new Error(`Unknown TRN ingredient ${leaf.ingredientId}`);
		}
		const { quantity, alternatives } = ingredientMeasure(
			ingredient,
			allocationAmount(ingredient, leaf, servings),
		);
		const state = text(
			[ingredient.state, ingredient.note, purchaseNote(ingredient, servings)]
				.map(ingredientText)
				.filter(Boolean)
				.join(" · "),
		);
		return {
			kind: "ingredient",
			col: 0,
			colspan,
			rowspan: 1,
			text: quantity,
			name: ingredientText(ingredient.name),
			state,
			...(alternatives
				? {
						alternatives: alternatives.map((choice) => ({
							...choice,
							name: ingredientText(choice.name),
						})),
					}
				: {}),
			essentialState: ESSENTIAL_STATE.test(state),
		};
	}

	const rows: FlowCell[][] = [];
	function place(node: FlowOperation, parentDepth: number | null): void {
		const depth = depthOf(node);
		const start = rows.length;
		for (const child of node.children) {
			if (isOperation(child)) place(child, depth);
			else rows.push([ingredientCell(child, depth)]);
		}
		const first = rows[start];
		if (!first) throw new Error(`Empty TRN operation: ${recipe.id}`);
		first.push({
			kind: "operation",
			col: depth,
			colspan: parentDepth === null ? 1 : parentDepth - depth,
			rowspan: rows.length - start,
			text: text(node.action),
			equipment: node.equipment,
		});
	}
	const root = compact(recipe.flow.root);
	place(root, null);
	// Nested operations on one row differ in depth, so columns order every row.
	for (const cells of rows) cells.sort((a, b) => a.col - b.col);

	const option = recipe.familyOptions.find(
		({ id }) => id === settings.familyChoice[recipe.id],
	);
	const side =
		option && familyDiners > 0
			? [
					`Side for ${familyDiners} ${familyDiners === 1 ? "person" : "people"}: ${ingredientMeasure(option, option.amount * familyDiners).quantity} ${ingredientText(option.ingredientName)}. ${ingredientText(option.note) || "Prepare separately and add only to plates that request it."}`,
				]
			: [];
	const pressure = recipe.ingredients
		.filter(({ scale, unit }) => scale === "minimum" && unit === "ml")
		.map(
			(ingredient) =>
				`Use at least ${ingredientAmount(ingredient, servings)} mL ${ingredientText(ingredient.name).toLowerCase()} for pressure cooking.`,
		);
	return {
		prep: [...recipe.flow.prep, ...pressure, ...side].map(text),
		columns: depthOf(root) + 1,
		rows,
	};
}

function ingredientHtml(cell: IngredientCell): string {
	const alternatives = (cell.alternatives ?? [])
		.map(
			(choice) =>
				` or <strong>${escapeHtml(choice.quantity)}</strong> ${escapeHtml(choice.name)}`,
		)
		.join("");
	return `<strong>${escapeHtml(cell.text)}</strong> ${escapeHtml(cell.name)}${alternatives}<small class="${cell.essentialState ? "trn-state-essential" : "trn-state-detail"}">${escapeHtml(cell.state)}</small>`;
}
function cellHtml(cell: FlowCell): string {
	return cell.kind === "ingredient"
		? `<th scope="row" colspan="${cell.colspan}" class="trn-ingredient">${ingredientHtml(cell)}</th>`
		: `<td rowspan="${cell.rowspan}" colspan="${cell.colspan}" class="trn-operation">${escapeHtml(cell.text)}</td>`;
}
export function gridHtml(title: string, grid: FlowGrid): string {
	return `<div class="trn-scroll" tabindex="0" role="region" aria-label="${escapeHtml(title)} cooking flow, scroll horizontally"><table class="trn-table"><tbody>${grid.prep.map((text) => `<tr><td colspan="${grid.columns}" class="trn-prep">${escapeHtml(text)}</td></tr>`).join("")}${grid.rows.map((cells) => `<tr>${cells.map(cellHtml).join("")}</tr>`).join("")}</tbody></table></div>`;
}
