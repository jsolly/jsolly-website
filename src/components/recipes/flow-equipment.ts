import { RecipeLibraryError } from "./recipe-library-error.js";
import type { FlowNode, RecipeFlow } from "./types.js";

// Canonical operation equipment identifiers.
const FLOW_EQUIPMENT: ReadonlySet<string> = new Set([
	"Air fryer",
	"Baking dish",
	"Blender",
	"Chopping board",
	"Grill",
	"Instant Pot",
	"Kitchen utensils",
	"Large bowl",
	"Microwave",
	"Oven",
	"Pans",
	"Serving dishes",
	"Sieve",
	"Slow cooker",
	"Small bowl",
	"Spiralizer",
	"Waffle iron",
]);

const isFlowEquipment = (name: string) => FLOW_EQUIPMENT.has(name);

/**
 * Every operation names at least one distinct, canonical piece of equipment.
 * Checked where canonical registries enter the app; returns the recipe it
 * checked so the check composes into the publication pipeline.
 */
export function requireOperationEquipment<
	Subject extends {
		readonly id: string;
		readonly flow: Pick<RecipeFlow, "root">;
	},
>(recipe: Subject): Subject {
	function visit(node: FlowNode): void {
		if (!("children" in node)) return;
		const { equipment } = node;
		if (
			equipment.length === 0 ||
			new Set(equipment).size !== equipment.length ||
			!equipment.every(isFlowEquipment)
		) {
			throw new RecipeLibraryError(
				`Recipe ${recipe.id} has an operation with missing, repeated or non-canonical equipment`,
			);
		}
		node.children.forEach(visit);
	}
	visit(recipe.flow.root);
	return recipe;
}
