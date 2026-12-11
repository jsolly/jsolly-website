const SENTENCES = /(?<=\.)\s+(?=[A-Z(])/u;
const CLAUSES = /;\s*/u;

export const OMITTED_PREPARATION = /^Check\b.*°[FC]|^For larger servings,/iu;

export function cookingNotes(state) {
	return state
		.split(" · ")
		.flatMap((part) => part.split(SENTENCES))
		.flatMap((part) => part.split(CLAUSES))
		.filter((part) => part.trim())
		.join(" · ");
}

/** Ingredient production labels do not change how the food is prepared. */
export function ingredientText(value) {
	return String(value ?? "")
		.replace(
			/\b(?:organic|conventionally grown|conventional(?! (?:oven|bake|heat)))\b\s*/giu,
			"",
		)
		.replace(/ {2,}/gu, " ")
		.trim();
}
