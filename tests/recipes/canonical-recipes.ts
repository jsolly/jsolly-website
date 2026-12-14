// The committed recipe registries and pure helpers over them, for the suites
// that hold built recipe pages to their canonical data.
import { parseCanonicalLibrary } from "../../src/components/recipes/recipe-schema.server.ts";
import recipesFile from "../../src/components/recipes/recipes.json" with {
	type: "json",
};
import retired from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import type {
	CanonicalRecipe,
	FlowNode,
	FlowOperation,
} from "../../src/components/recipes/types.ts";

const SPACES = /\s+/gu;

export type { CanonicalRecipe, FlowNode };

export interface CanonicalRecipeCatalog {
	readonly recipes: readonly CanonicalRecipe[];
	readonly retired: typeof retired;
}

/** The committed registries, read through the schema the build reads them with. */
export function loadCanonicalRecipes(): Promise<CanonicalRecipeCatalog> {
	return Promise.resolve({
		recipes: parseCanonicalLibrary(recipesFile).recipes,
		retired,
	});
}

export function findRecipe(
	recipes: readonly CanonicalRecipe[],
	id: string,
): CanonicalRecipe {
	const found = recipes.find((recipe) => recipe.id === id);
	if (!found) {
		throw new Error(`Canonical recipe not found: ${id}`);
	}
	return found;
}

function isFlowBranch(node: FlowNode): node is FlowOperation {
	return "children" in node;
}

export function collectFlowLeaves(node: FlowNode): string[] {
	if (isFlowBranch(node)) {
		return node.children.flatMap(collectFlowLeaves);
	}
	return [node.ingredientId];
}

export function countFlowBranches(node: FlowNode): number {
	if (!isFlowBranch(node)) return 0;
	return (
		1 +
		node.children.reduce((total, child) => total + countFlowBranches(child), 0)
	);
}

export function normalizeText(value: string | null | undefined): string {
	return (value ?? "").replace(SPACES, " ").trim();
}

export function sortStrings(values: readonly string[]): string[] {
	return [...values].sort((left, right) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
}

/** Orders strings by the locale's collation, where `sortStrings` orders by code unit. */
export const byText = (a: string, b: string) => a.localeCompare(b);
