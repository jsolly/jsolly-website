import MiniSearch from "minisearch";
import { articleSearchOptions, type SearchEntry } from "./search.js";

type SearchSource = SearchEntry & { text: string };

export function buildSearchIndex(entries: SearchSource[]) {
	// MiniSearch throws on a repeated slug, so the build fails on it.
	const index = new MiniSearch<SearchSource>(articleSearchOptions);
	index.addAll(entries);
	return { version: 1, index: index.toJSON() };
}
