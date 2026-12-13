// The release's summary download (/recipes/data/summaries/library-<release>.json):
// its path, and the parser that admits it only when it belongs to the page's
// release and holds every field browsing reads.

import type { ReleaseId } from "../../lib/release-id.ts";
import {
	dietaryLabels,
	nutritionHighlights,
	SERVING_CHOICES,
} from "./constants.ts";
import {
	fieldsOf,
	isArrayOf,
	isBoolean,
	isFiniteNumber,
	isRecipeType,
	isRecord,
	isString,
} from "./guards.ts";
import type {
	NutrientFlags,
	NutritionPill,
	RecipeCardSummary,
	RecipeType,
	SummaryRecipe,
} from "./types.ts";

/** A parsed summary download. */
export interface BrowseLibrary {
	readonly schemaVersion: 1;
	readonly release: ReleaseId;
	readonly recipes: readonly SummaryRecipe[];
}

/**
 * A download belongs to another release than the page: the reader must update
 * and reload, so callers branch on `code` rather than the message.
 */
class ReleaseMismatchError extends Error {
	override readonly name = "ReleaseMismatchError";
	readonly code = "RECIPE_RELEASE_MISMATCH";
}

const DEPLOYMENT_PIN = /^\?dpl=dpl_[A-Za-z0-9]+$/u;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const INCOMPLETE = "The recipe library download is incomplete. Try again.";
const libraries = new Map<string, Promise<BrowseLibrary>>();

export function browseLibraryPath(release: ReleaseId): string {
	return `/recipes/data/summaries/library-${release}.json`;
}

/** Throws ReleaseMismatchError unless the download names the page's release. */
export function requireRelease(value: unknown, release: ReleaseId): void {
	const { release: downloaded } = fieldsOf(value);
	if (downloaded !== release)
		throw new ReleaseMismatchError(
			"A newer recipe library is available. Update and reload to continue.",
		);
}

const isIdentified = (value: unknown): value is { readonly id: string } => {
	const { id } = fieldsOf(value);
	return isString(id);
};

const isNamed = (
	value: unknown,
): value is { readonly id: string; readonly name: string } => {
	const { id, name } = fieldsOf(value);
	return isString(id) && isString(name);
};

const isNullableNumber = (value: unknown): value is number | null =>
	value === null || isFiniteNumber(value);

const isNutrientFlags = (value: unknown): value is NutrientFlags => {
	const { immune, iron, omega } = fieldsOf(value);
	return isBoolean(immune) && isBoolean(iron) && isBoolean(omega);
};

function isCardImage(value: unknown): value is RecipeCardSummary["image"] {
	if (value === null) return true;
	const { cardSrc, cardSrcset, width, height, alt } = fieldsOf(value);
	return (
		isString(cardSrc) &&
		isString(cardSrcset) &&
		isFiniteNumber(width) &&
		isFiniteNumber(height) &&
		isString(alt)
	);
}

const isNutritionPill = (value: unknown): value is NutritionPill => {
	const { key, label, description } = fieldsOf(value);
	return (
		isString(key) &&
		Object.hasOwn(nutritionHighlights, key) &&
		isString(label) &&
		isString(description)
	);
};

const isDietaryPill = (
	value: unknown,
): value is RecipeCardSummary["dietaryPills"][number] => {
	const { key, label } = fieldsOf(value);
	return isString(key) && Object.hasOwn(dietaryLabels, key) && isString(label);
};

/** A card for the recipe it summarizes. */
function isCard(
	value: unknown,
	id: string,
	type: RecipeType,
): value is RecipeCardSummary {
	const {
		id: cardId,
		type: cardType,
		title,
		image,
		activeMinutes,
		sourceRecipe,
		appliancesNeeded,
		familyOptions,
		netCarbs,
		nutritionPills,
		dietaryPills,
	} = fieldsOf(value);
	return (
		cardId === id &&
		cardType === type &&
		isString(title) &&
		isCardImage(image) &&
		isNullableNumber(activeMinutes) &&
		isBoolean(sourceRecipe) &&
		isArrayOf(appliancesNeeded, isString) &&
		isArrayOf(familyOptions, isIdentified) &&
		isNullableNumber(netCarbs) &&
		isArrayOf(nutritionPills, isNutritionPill) &&
		isArrayOf(dietaryPills, isDietaryPill)
	);
}

function isSummaryRecipe(value: unknown): value is SummaryRecipe {
	const {
		id,
		type,
		proteinType,
		vegetarian,
		dumpAndGo,
		starches,
		appliancesNeeded,
		ingredients,
		familyOptions,
		browse,
	} = fieldsOf(value);
	const { card, flags } = fieldsOf(browse);
	return (
		isString(id) &&
		ID.test(id) &&
		isRecipeType(type) &&
		isString(proteinType) &&
		isBoolean(vegetarian) &&
		isBoolean(dumpAndGo) &&
		isArrayOf(starches, isString) &&
		isArrayOf(appliancesNeeded, isString) &&
		isArrayOf(ingredients, isNamed) &&
		isArrayOf(familyOptions, isIdentified) &&
		isCard(card, id, type) &&
		isRecord(flags) &&
		SERVING_CHOICES.every((servings) => isNutrientFlags(flags[servings]))
	);
}

/** Validate the static download once, before filters or card rendering consume it. */
export function parseBrowseLibrary(
	value: unknown,
	release: ReleaseId,
): BrowseLibrary {
	requireRelease(value, release);
	const { schemaVersion, recipes } = fieldsOf(value);
	if (
		schemaVersion !== 1 ||
		!isArrayOf(recipes, isSummaryRecipe) ||
		new Set(recipes.map(({ id }) => id)).size !== recipes.length
	)
		throw new Error(INCOMPLETE);
	return { schemaVersion, release, recipes };
}

/** Fetches with the browser's `fetch` signature. */
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** One release-bound request per URL; a failed request can be retried. */
export function loadBrowseArtifact<Artifact>(
	cache: Map<string, Promise<Artifact>>,
	release: ReleaseId,
	fetcher: Fetcher,
	url: string,
	path: string,
	parse: (value: unknown, release: ReleaseId) => Artifact,
): Promise<Artifact> {
	if (
		url !== path &&
		!(url.startsWith(path) && DEPLOYMENT_PIN.test(url.slice(path.length)))
	)
		throw new Error("Invalid recipe library URL.");
	const cached = cache.get(url);
	if (cached !== undefined) return cached;
	const pending = (async () => {
		const response = await fetcher(url, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(15000),
		});
		if (response.status === 404)
			throw new ReleaseMismatchError(
				"This recipe library version is no longer available. Update and reload to continue.",
			);
		if (!response.ok)
			throw new Error(
				"Recipes could not be loaded. Your current results are still here.",
			);
		return parse(await response.json(), release);
	})();
	cache.set(url, pending);
	pending.catch(() => {
		if (cache.get(url) === pending) cache.delete(url);
	});
	return pending;
}

export function loadBrowseLibrary(
	release: ReleaseId,
	{
		fetcher = fetch,
		url = browseLibraryPath(release),
	}: { readonly fetcher?: Fetcher; readonly url?: string } = {},
): Promise<BrowseLibrary> {
	return loadBrowseArtifact(
		libraries,
		release,
		fetcher,
		url,
		browseLibraryPath(release),
		parseBrowseLibrary,
	);
}
