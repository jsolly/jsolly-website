// The one failure the published-library boundary raises. Each kind names a
// broken link or rule, so callers and tests read fields, never message text.
const FAULTS = {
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
} as const satisfies Readonly<Record<string, string>>;

export type RecipeLibraryFault = keyof typeof FAULTS;

export class RecipeLibraryError extends Error {
	override readonly name = "RecipeLibraryError";
	readonly recipeId: string;
	readonly kind: RecipeLibraryFault;
	/** The unresolved value, such as an unknown weight reference id. */
	readonly subject: string | undefined;

	constructor(recipeId: string, kind: RecipeLibraryFault, subject?: string) {
		super(
			`Recipe ${recipeId} ${FAULTS[kind]}${subject === undefined ? "" : `: ${subject}`}`,
		);
		this.recipeId = recipeId;
		this.kind = kind;
		this.subject = subject;
	}
}
