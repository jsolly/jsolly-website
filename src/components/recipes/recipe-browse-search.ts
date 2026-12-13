// The release's search download (/recipes/data/search/index-<release>.json):
// one serialized index per distinct servings choice, downloaded only for a
// nonblank query and restored at most once per index.
import type { AsPlainObject } from "minisearch";
import type { ReleaseId } from "../../lib/release-id.ts";
import {
	fieldsOf,
	isArrayOf,
	isFiniteNumber,
	isInteger,
	isRecord,
	isRecordOf,
	isString,
} from "./guards.ts";
import type { BrowseState } from "./recipe-browse.ts";
import {
	type Fetcher,
	loadBrowseArtifact,
	requireRelease,
} from "./recipe-browse-library.ts";
import {
	type RecipeSearchIndex,
	restoreRecipeSearchIndex,
} from "./recipe-search.ts";
import { byServings } from "./recipe-settings.ts";
import type { ServingChoice } from "./types.ts";

/** A parsed search download. */
export interface BrowseSearch {
	readonly release: ReleaseId;
	/** The index for a servings choice, restored on first use. */
	index(servings: ServingChoice): RecipeSearchIndex;
}

const INCOMPLETE = "The recipe search download is incomplete. Try again.";
const searches = new Map<string, Promise<BrowseSearch>>();

export function browseSearchPath(release: ReleaseId): string {
	return `/recipes/data/search/index-${release}.json`;
}

const isNumberArray = (value: unknown): value is readonly number[] =>
	isArrayOf(value, isFiniteNumber);
/** A term's postings in one field: term frequency by document short id. */
const isPostings = (
	value: unknown,
): value is Readonly<Record<string, number>> =>
	isRecordOf(value, isFiniteNumber);
const isTermEntry = (
	value: unknown,
): value is [string, Record<string, Record<string, number>>] =>
	Array.isArray(value) &&
	value.length === 2 &&
	isString(value[0]) &&
	isRecordOf(value[1], isPostings);

/** MiniSearch's serialized index (its toJSON), checked field by field. */
function isSerializedIndex(value: unknown): value is AsPlainObject {
	const {
		documentCount,
		nextId,
		documentIds,
		fieldIds,
		fieldLength,
		averageFieldLength,
		storedFields,
		dirtCount,
		index,
		serializationVersion,
	} = fieldsOf(value);
	return (
		isInteger(documentCount) &&
		isInteger(nextId) &&
		isRecordOf(documentIds, isString) &&
		isRecordOf(fieldIds, isInteger) &&
		isRecordOf(fieldLength, isNumberArray) &&
		isNumberArray(averageFieldLength) &&
		isRecordOf(storedFields, isRecord) &&
		(dirtCount === undefined || isInteger(dirtCount)) &&
		isArrayOf(index, isTermEntry) &&
		isInteger(serializationVersion)
	);
}

/** Validate the download, then restore each servings choice's index when a search first needs it. */
export function parseBrowseSearch(
	value: unknown,
	release: ReleaseId,
): BrowseSearch {
	requireRelease(value, release);
	const { schemaVersion, indexes, searchIndexes } = fieldsOf(value);
	const positions = fieldsOf(searchIndexes);
	if (schemaVersion !== 1 || !isArrayOf(indexes, isSerializedIndex))
		throw new Error(INCOMPLETE);
	const serialized = byServings((servings) => {
		const position = positions[servings];
		const index = isInteger(position) ? indexes[position] : undefined;
		if (!index) throw new Error(INCOMPLETE);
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

export function loadBrowseSearch(
	release: ReleaseId,
	{
		fetcher = fetch,
		url = browseSearchPath(release),
	}: { readonly fetcher?: Fetcher; readonly url?: string } = {},
): Promise<BrowseSearch> {
	return loadBrowseArtifact(
		searches,
		release,
		fetcher,
		url,
		browseSearchPath(release),
		parseBrowseSearch,
	);
}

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
