// What the recipe library leaves in its history entry so Back restores the
// collection as the reader left it: the results with every card loaded, in
// their order and with their shuffle seed, the search, how far the reader had
// loaded and scrolled, and the recipe they opened. The library writes it on leaving and reads it on return.

import { fieldsOf, isRecord } from "../../lib/guards.js";
import type { ReleaseId } from "../../lib/release-id.js";
import type { BrowseResult } from "./recipe-summary.js";
import type { RecipeType } from "./types.js";

/** The history entry field a visit is kept in. */
const VISIT_KEY = "recipeList";

/** Where the reader was on the page: scrolled to `scrollY`, having opened `openedId` ("" for none). */
export interface VisitPosition {
	readonly scrollY: number;
	readonly openedId: string;
}

/** The library as the reader left it. */
export interface LibraryVisit extends VisitPosition {
	/** Whether it showed the saved collection rather than the release's library. */
	readonly saved: boolean;
	readonly collection: RecipeType;
	readonly query: string;
	/** How many of the result's cards were showing. */
	readonly limit: number;
	/** The results, with every card loaded in the order shown. */
	readonly result: BrowseResult;
}

/**
 * A visit some release of the library wrote with `withLibraryVisit`. The
 * reader's browser keeps it across releases, so one written by another
 * release may have another shape; this release's has its own.
 */
function isVisitOf(value: unknown, release: ReleaseId): value is LibraryVisit {
	const { result } = fieldsOf(value);
	const { release: written } = fieldsOf(result);
	return written === release;
}

/**
 * The visit kept in a history entry's `state` for this release. An entry
 * without one, or with one another release wrote, has none to restore.
 */
export function readLibraryVisit(
	state: unknown,
	release: ReleaseId,
): LibraryVisit | null {
	const visit = fieldsOf(state)[VISIT_KEY];
	return isVisitOf(visit, release) ? visit : null;
}

/** History `state` with `visit` kept in it, beside whatever else the entry holds. */
export function withLibraryVisit(
	state: unknown,
	visit: LibraryVisit,
): Readonly<Record<string, unknown>> {
	return { ...(isRecord(state) ? state : {}), [VISIT_KEY]: visit };
}
