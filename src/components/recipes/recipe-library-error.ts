// The one failure the published-library boundary raises: a well-formed
// registry whose records do not link up. The message names the recipe and the
// broken rule.
export class RecipeLibraryError extends Error {
	override readonly name = "RecipeLibraryError";
}
