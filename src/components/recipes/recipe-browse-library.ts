// The release's summary download (/recipes/data/summaries/library-<release>.json):
// its path, and the parser that admits it only when it belongs to the page's
// release.

import { fieldsOf, isArrayOf, isRecord } from "../../lib/guards.js";
import type { ReleaseId } from "../../lib/release-id.js";
import {
	BrowseDownloadError,
	type ReleaseDownload,
	requireRelease,
} from "./recipe-browse-download.js";
import type { SummaryRecipe } from "./types.js";

/** A parsed summary download. */
export interface BrowseLibrary {
	readonly schemaVersion: 1;
	readonly release: ReleaseId;
	readonly recipes: readonly SummaryRecipe[];
}

export function browseLibraryPath(release: ReleaseId): string {
	return `/recipes/data/summaries/library-${release}.json`;
}

/**
 * A summary record of the release's library. The build writes each one
 * (recipe-browse-library.server.ts) into a file named for its release, so a
 * record of the right release has the shape the build gave it.
 */
const isSummaryRecipe = (value: unknown): value is SummaryRecipe =>
	isRecord(value);

function parseBrowseLibrary(value: unknown, release: ReleaseId): BrowseLibrary {
	requireRelease(value, release);
	const { schemaVersion, recipes } = fieldsOf(value);
	if (schemaVersion !== 1 || !isArrayOf(recipes, isSummaryRecipe))
		throw new BrowseDownloadError("RECIPE_LIBRARY_INCOMPLETE");
	return { schemaVersion, release, recipes };
}

/** The summary download, for a downloader to fetch and admit. */
export const browseLibraryDownload: ReleaseDownload<BrowseLibrary> = {
	path: browseLibraryPath,
	parse: parseBrowseLibrary,
	incomplete: "RECIPE_LIBRARY_INCOMPLETE",
};
