// The one failure the published-library boundary raises. Each fault names
// the broken rule and the recipe as data, so callers branch on the fault
// instead of parsing the message.

/** Rules whose fault is fully described by the rule and the recipe id. */
type RecipeRule =
	| "missing-ingredient-rows"
	| "mismatched-ingredient-rows"
	| "missing-family-option-rows"
	| "mismatched-family-option-rows"
	| "rows-for-unknown-recipe"
	| "invalid-operation-equipment"
	| "retired"
	| "not-keto"
	| "missing-shared-table"
	| "missing-nutrition-estimate"
	| "inconsistent-net-carbs";

export type RecipeLibraryFault =
	| {
			readonly kind: "unknown-weight-reference";
			readonly recipeId: string;
			/** The weightRef the weight registry does not hold. */
			readonly weightRef: string;
	  }
	| {
			readonly kind: "stale-ingredient-snapshot";
			readonly recipeId: string;
			/** The ingredient or side whose recorded snapshot no longer matches it. */
			readonly ingredientId: string;
	  }
	| {
			readonly kind: "macro-total-mismatch";
			readonly recipeId: string;
			/** The estimated macro whose row total differs from the recorded value. */
			readonly field: string;
	  }
	| { readonly kind: RecipeRule; readonly recipeId: string };

const FAULTS: Readonly<Record<RecipeLibraryFault["kind"], string>> = {
	"unknown-weight-reference":
		"names a weight reference the registry does not hold",
	"missing-ingredient-rows": "has no ingredient nutrition rows",
	"mismatched-ingredient-rows":
		"has ingredient nutrition rows that do not match its ingredients one to one",
	"missing-family-option-rows":
		"has optional sides but no family-option nutrition rows",
	"mismatched-family-option-rows":
		"has family-option nutrition rows that do not match its optional sides one to one",
	"rows-for-unknown-recipe": "has nutrition rows but is not in the library",
	"invalid-operation-equipment":
		"has an operation with missing, repeated or non-canonical equipment",
	retired: "is retired and cannot be published",
	"not-keto": "does not qualify as keto",
	"missing-shared-table": "has no shared-table guidance",
	"missing-nutrition-estimate": "has no nutrition estimate",
	"inconsistent-net-carbs":
		"records net carbs other than carbs minus fiber and erythritol",
	"stale-ingredient-snapshot":
		"has a nutrition snapshot that no longer matches its ingredient; rerun reconcile-nutrition",
	"macro-total-mismatch":
		"records a macro other than the per-serving total of its nutrition rows",
};

function describeFault(fault: RecipeLibraryFault): string {
	const detail =
		fault.kind === "unknown-weight-reference"
			? `: ${fault.weightRef}`
			: fault.kind === "stale-ingredient-snapshot"
				? `: ${fault.ingredientId}`
				: fault.kind === "macro-total-mismatch"
					? `: ${fault.field}`
					: "";
	return `Recipe ${fault.recipeId} ${FAULTS[fault.kind]}${detail}`;
}

export class RecipeLibraryError extends Error {
	override readonly name = "RecipeLibraryError";
	readonly fault: RecipeLibraryFault;

	constructor(fault: RecipeLibraryFault) {
		super(describeFault(fault));
		this.fault = fault;
	}
}
