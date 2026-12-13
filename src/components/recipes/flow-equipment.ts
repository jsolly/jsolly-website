import type { FlowNode, RecipeFlow } from "./types.ts";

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
 * Checked where canonical registries enter the app.
 */
export function validateOperationEquipment(recipe: {
	readonly id: string;
	readonly flow: Pick<RecipeFlow, "root">;
}): true {
	function visit(node: FlowNode): void {
		if (!("children" in node)) return;
		const { equipment } = node;
		if (
			!equipment.length ||
			new Set(equipment).size !== equipment.length ||
			!equipment.every(isFlowEquipment)
		)
			throw new Error(`Invalid operation equipment: ${recipe.id}`);
		node.children.forEach(visit);
	}
	visit(recipe.flow.root);
	return true;
}
