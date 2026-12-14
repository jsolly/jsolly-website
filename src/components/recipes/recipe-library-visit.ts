// What the recipe library leaves in its history entry so Back restores the
// collection as the reader left it: the results with every card loaded, in
// their order and with their shuffle seed, the search, how far the reader had
// loaded and scrolled, and the recipe they opened. The library writes it on leaving and reads it on return.

import {
	fieldsOf,
	isArrayOf,
	isBoolean,
	isFiniteNumber,
	isInteger,
	isRecord,
	isRecordOf,
	isString,
} from "../../lib/guards.js";
import type { ReleaseId } from "../../lib/release-id.js";
import { isRecipeType } from "./guards.js";
import { isRecipeCardSummary } from "./recipe-browse-library.js";
import { isApplianceKey } from "./recipe-settings.js";
import type { BrowseResult, FilterChoices } from "./recipe-summary.js";
import type { CheckFilter, RecipeType } from "./types.js";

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

const CHECK_FILTERS: readonly CheckFilter[] = [
	"vegetarianOnly",
	"immuneSupport",
	"ironRich",
	"omega3",
	"dumpAndGo",
];

const isAvailability = (
	value: unknown,
): value is Readonly<Record<string, boolean>> => isRecordOf(value, isBoolean);

const isAppliance = (value: unknown) =>
	isString(value) && isApplianceKey(value);

function isFilterChoices(value: unknown): value is FilterChoices {
	const {
		matchesDefaultInventory,
		proteinChoice,
		starchChoice,
		ingredientChoice,
		flags,
		shownAppliances,
		smoothieIngredients,
		collectionHasIron,
	} = fieldsOf(value);
	const checks = fieldsOf(flags);
	return (
		isBoolean(matchesDefaultInventory) &&
		isAvailability(proteinChoice) &&
		isAvailability(starchChoice) &&
		isAvailability(ingredientChoice) &&
		CHECK_FILTERS.every((filter) => isBoolean(checks[filter])) &&
		isArrayOf(shownAppliances, isAppliance) &&
		isRecordOf(smoothieIngredients, isString) &&
		isBoolean(collectionHasIron)
	);
}

function isBrowseResult(
	value: unknown,
	release: ReleaseId,
): value is BrowseResult {
	const {
		release: resultRelease,
		cards,
		total,
		page,
		nextPage,
		seed,
		filterChoices,
	} = fieldsOf(value);
	return (
		resultRelease === release &&
		isArrayOf(cards, isRecipeCardSummary) &&
		isInteger(total) &&
		isInteger(page) &&
		(nextPage === null || isInteger(nextPage)) &&
		isString(seed) &&
		isFilterChoices(filterChoices)
	);
}

/**
 * The visit kept in a history entry's `state` for this release. An entry
 * without one, or with one an earlier release wrote, has none to restore;
 * one this release wrote in another shape is a fault and throws.
 */
export function readLibraryVisit(
	state: unknown,
	release: ReleaseId,
): LibraryVisit | null {
	const visit = fieldsOf(state)[VISIT_KEY];
	if (visit === undefined) return null;
	const { saved, collection, query, limit, result, scrollY, openedId } =
		fieldsOf(visit);
	const { release: written } = fieldsOf(result);
	if (written !== release) return null;
	if (
		isBoolean(saved) &&
		isRecipeType(collection) &&
		isString(query) &&
		isInteger(limit) &&
		limit > 0 &&
		isBrowseResult(result, release) &&
		isFiniteNumber(scrollY) &&
		isString(openedId)
	)
		return { saved, collection, query, limit, result, scrollY, openedId };
	throw new Error(
		`The recipe library's history entry for release ${release} is unreadable.`,
	);
}

/** History `state` with `visit` kept in it, beside whatever else the entry holds. */
export function withLibraryVisit(
	state: unknown,
	visit: LibraryVisit,
): Readonly<Record<string, unknown>> {
	return { ...(isRecord(state) ? state : {}), [VISIT_KEY]: visit };
}
