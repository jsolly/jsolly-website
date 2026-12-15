// The release's search download (/recipes/data/search/index-<release>.json):
// one serialized index per distinct servings choice, downloaded only for a
// nonblank query and restored at most once per index.
import type { AsPlainObject } from "minisearch";
import { fieldsOf, isArrayOf, isInteger, isRecord } from "../../lib/guards.js";
import type { ReleaseId } from "../../lib/release-id.js";
import type { BrowseState } from "./recipe-browse.js";
import {
	BrowseDownloadError,
	type ReleaseDownload,
	requireRelease,
} from "./recipe-browse-download.js";
import {
	type RecipeSearchIndex,
	restoreRecipeSearchIndex,
} from "./recipe-search.js";
import { byServings } from "./recipe-settings.js";
import type { ServingChoice } from "./types.js";

/** A parsed search download. */
export interface BrowseSearch {
	readonly release: ReleaseId;
	/** The index for a servings choice, restored on first use. */
	index(servings: ServingChoice): RecipeSearchIndex;
}

export function browseSearchPath(release: ReleaseId): string {
	return `/recipes/data/search/index-${release}.json`;
}

/**
 * One serialized index (MiniSearch's toJSON). The build writes them
 * (recipe-browse-library.server.ts) into a file named for its release, so an
 * index of the right release has the shape MiniSearch gave it.
 */
const isSerializedIndex = (value: unknown): value is AsPlainObject =>
	isRecord(value);

/** Validate the download, then restore each servings choice's index when a search first needs it. */
export function parseBrowseSearch(
	value: unknown,
	release: ReleaseId,
): BrowseSearch {
	requireRelease(value, release);
	const { schemaVersion, indexes, searchIndexes } = fieldsOf(value);
	const positions = fieldsOf(searchIndexes);
	if (schemaVersion !== 1 || !isArrayOf(indexes, isSerializedIndex))
		throw new BrowseDownloadError("RECIPE_SEARCH_INCOMPLETE");
	const serialized = byServings((servings) => {
		const position = positions[servings];
		const index = isInteger(position) ? indexes[position] : undefined;
		if (!index) throw new BrowseDownloadError("RECIPE_SEARCH_INCOMPLETE");
		return index;
	});
	const restored = new Map<AsPlainObject, RecipeSearchIndex>();
	return {
		release,
		index(servings) {
			const json = serialized[servings];
			const cached = restored.get(json);
			if (cached) return cached;
			const index = restoreRecipeSearchIndex(json);
			restored.set(json, index);
			return index;
		},
	};
}

/** The search download, for a downloader to fetch and admit. */
export const browseSearchDownload: ReleaseDownload<BrowseSearch> = {
	path: browseSearchPath,
	parse: parseBrowseSearch,
	incomplete: "RECIPE_SEARCH_INCOMPLETE",
};

/**
 * The state with the release's search index for its servings. A nonblank query
 * needs the search download; a blank one searches nothing and needs none.
 */
export function browseLibraryState<State extends BrowseState>(
	search: BrowseSearch | null,
	state: State,
): State {
	if (!state.query.trim()) return state;
	if (!search)
		throw new Error("Searching the recipe library needs its search download.");
	return { ...state, searchIndex: search.index(state.settings.servings) };
}
