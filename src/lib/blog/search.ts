import MiniSearch, { type AsPlainObject } from "minisearch";
import { fieldsOf, isRecord } from "../guards.js";

/** The fields of a post the build indexes, besides its article text. */
export interface SearchEntry {
	slug: string;
	title: string;
	description: string;
}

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

// MiniSearch owns its serialized format: loadJS refuses a version it can't read.
const isSerializedIndex = (value: unknown): value is AsPlainObject =>
	isRecord(value);

/**
 * The search over the downloaded index (buildSearchIndex): the slugs of the
 * posts a query matches, best match first. Full article bodies are indexed at
 * build time; only the serialized term index reaches the browser.
 */
export function createArticleSearch(json: unknown) {
	const { version, index: serialized } = fieldsOf(json);
	if (version !== 1 || !isSerializedIndex(serialized))
		throw new Error("The search index is not a version 1 index.");
	const index = MiniSearch.loadJS<SearchEntry>(
		serialized,
		articleSearchOptions,
	);
	return (query: string): string[] =>
		query.trim() ? index.search(query).map(({ id }): string => id) : [];
}
