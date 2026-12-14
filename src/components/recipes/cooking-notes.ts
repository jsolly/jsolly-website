const SENTENCES = /(?<=\.)\s+(?=[A-Z(])/u;
const CLAUSES = /;\s*/u;
const PRODUCTION_LABELS =
	/\b(?:organic|conventionally grown|conventional(?! (?:oven|bake|heat)))\b\s*/giu;
const REPEATED_SPACES = / {2,}/gu;

export const OMITTED_PREPARATION = /^Check\b.*°[FC]|^For larger servings,/iu;

/** Split a cooking state into short sentence and clause notes, joined by " · ". */
export function cookingNotes(state: string): string {
	return state
		.split(" · ")
		.flatMap((part) => part.split(SENTENCES))
		.flatMap((part) => part.split(CLAUSES))
		.filter((part) => part.trim())
		.join(" · ");
}

/** Ingredient production labels do not change how the food is prepared. */
export function ingredientText(value: string): string {
	return value
		.replace(PRODUCTION_LABELS, "")
		.replace(REPEATED_SPACES, " ")
		.trim();
}
