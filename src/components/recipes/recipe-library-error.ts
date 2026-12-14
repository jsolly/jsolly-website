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
	| "missing-shared-table";

export type RecipeLibraryFault =
	| {
			readonly kind: "unknown-weight-reference";
			readonly recipeId: string;
			/** The weightRef the weight registry does not hold. */
			readonly weightRef: string;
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
};

function describeFault(fault: RecipeLibraryFault): string {
	const detail =
		fault.kind === "unknown-weight-reference" ? `: ${fault.weightRef}` : "";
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
