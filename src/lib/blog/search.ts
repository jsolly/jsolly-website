import MiniSearch, { type AsPlainObject } from "minisearch";
import { z } from "zod";

// The search island parses the index envelope in the browser, under the
// site's CSP without unsafe-eval.
z.config({ jitless: true });

/** The fields of a post the build indexes, besides its article text. */
export interface SearchEntry {
	slug: string;
	title: string;
	description: string;
}

const searchIndex = z.object({
	version: z.literal(1),
	index: z.custom<AsPlainObject>(
		(value) =>
			typeof value === "object" && value !== null && !Array.isArray(value),
	),
});

// Build and load must agree on field order, tokenization and query behavior.
export const articleSearchOptions = {
	idField: "slug",
	fields: ["title", "description", "text"],
	searchOptions: {
		boost: { title: 8, description: 3, text: 1 },
		combineWith: "AND",
		prefix: (term: string) => term.length >= 2,
		fuzzy: (term: string) => {
			if (term.length >= 5) return 0.25;
			return term.length === 4 ? 0.2 : false;
		},
		maxFuzzy: 2,
	},
} satisfies ConstructorParameters<typeof MiniSearch<SearchEntry>>[0];

// Full article bodies are indexed at build time; only MiniSearch's
// serialized term index, whose format it owns, reaches the browser.
export function parseSearchIndex(json: unknown) {
	return searchIndex.parse(json);
}

/** The search over a parsed index: the slugs of the posts a query matches, best match first. */
export function createArticleSearch(
	serialized: ReturnType<typeof parseSearchIndex>,
) {
	const index = MiniSearch.loadJS<SearchEntry>(
		serialized.index,
		articleSearchOptions,
	);
	return (query: string): string[] =>
		query.trim() ? index.search(query).map(({ id }): string => id) : [];
}
