// A recipe's pack (/recipes/data/packs/<id>.json) carries the published recipe
// that detail and print views render. A pack belongs to one release: the
// request names the page's release, and the server answers 409 for another.
import type { ReleaseId } from "../../lib/release-id.ts";
import {
	fieldsOf,
	isArrayOf,
	isRecipeType,
	isRecord,
	isString,
} from "./guards.ts";
import type { BrowseDownloadPorts } from "./recipe-browse-download.ts";
import type { Recipe } from "./types.ts";

/** Why a pack could not be used. */
export type RecipePackFailure =
	/** The pack belongs to another release than the page. */
	| "RECIPE_RELEASE_MISMATCH"
	/** The body is not JSON, or not this recipe's pack. */
	| "RECIPE_PACK_INCOMPLETE"
	/** No usable response: a network error, a time-out or another status. */
	| "RECIPE_PACK_UNAVAILABLE";

const FAILURE_COPY: Readonly<Record<RecipePackFailure, string>> = {
	RECIPE_RELEASE_MISMATCH:
		"This recipe belongs to a different site version. Reload to get the current recipe.",
	RECIPE_PACK_INCOMPLETE: "The recipe download is incomplete. Try again.",
	RECIPE_PACK_UNAVAILABLE:
		"The recipe could not be loaded. Check your connection and try again.",
};

/** A pack failure. Its message is the copy the reader sees. */
export class RecipePackError extends Error {
	override readonly name = "RecipePackError";
	readonly code: RecipePackFailure;

	constructor(code: RecipePackFailure, options?: ErrorOptions) {
		super(FAILURE_COPY[code], options);
		this.code = code;
	}
}

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const TIMEOUT_MS = 15_000;

const isIdentified = (value: unknown): value is { readonly id: string } => {
	const { id } = fieldsOf(value);
	return isString(id);
};

/**
 * Whether `value` is the published recipe `id`. The build checks every pack
 * against the recipe schema (recipe-schema.server.ts), and a pack reaches a
 * view only once its release names that build, so this check confirms the
 * recipe's identity and the lists its views iterate rather than repeating
 * the schema in the browser.
 */
export function isPackedRecipe(value: unknown, id: string): value is Recipe {
	const {
		id: recipeId,
		type,
		title,
		nutrition,
		ingredients,
		familyOptions,
		calculation,
	} = fieldsOf(value);
	const { rows, nutrients, familyRows } = fieldsOf(calculation);
	return (
		recipeId === id &&
		isRecipeType(type) &&
		isString(title) &&
		isRecord(nutrition) &&
		isArrayOf(ingredients, isIdentified) &&
		isArrayOf(familyOptions, isIdentified) &&
		isArrayOf(rows, isRecord) &&
		isArrayOf(nutrients, isRecord) &&
		isArrayOf(familyRows, isRecord)
	);
}

/** The recipe a pack carries, admitted only for `release` and `id`. */
function recipeFromPack(
	value: unknown,
	id: string,
	release: ReleaseId,
): Recipe {
	const { schemaVersion, releaseId, recipe } = fieldsOf(value);
	if (releaseId !== release)
		throw new RecipePackError("RECIPE_RELEASE_MISMATCH");
	if (schemaVersion !== 1 || !isPackedRecipe(recipe, id))
		throw new RecipePackError("RECIPE_PACK_INCOMPLETE");
	return recipe;
}

/** Loads a recipe of the loader's release; ids that are not recipe ids reject without a request. */
export type RecipePackLoader = (id: string) => Promise<Recipe>;

/**
 * A loader for `release`'s packs that shares one request among concurrent and
 * later loads of a recipe, so repeated prints download it once. A failed
 * request is forgotten, so the next load retries it. A request still pending
 * after fifteen seconds is aborted and fails as RECIPE_PACK_UNAVAILABLE.
 */
export function createRecipePackLoader(
	ports: BrowseDownloadPorts,
	release: ReleaseId,
): RecipePackLoader {
	const requests = new Map<string, Promise<Recipe>>();

	async function request(id: string): Promise<Recipe> {
		const controller = new AbortController();
		const cancelTimeout = ports.timers.after(TIMEOUT_MS, () =>
			controller.abort(
				new DOMException("Recipe download timed out", "TimeoutError"),
			),
		);
		try {
			return recipeFromPack(await receive(id, controller.signal), id, release);
		} finally {
			cancelTimeout();
		}
	}

	async function receive(id: string, signal: AbortSignal): Promise<unknown> {
		const response = await ports
			.fetch(`/recipes/data/packs/${id}.json`, {
				headers: { Accept: "application/json", "X-Recipe-Release": release },
				signal,
			})
			.catch((cause: unknown) => {
				throw new RecipePackError("RECIPE_PACK_UNAVAILABLE", { cause });
			});
		if (response.status === 409)
			throw new RecipePackError("RECIPE_RELEASE_MISMATCH");
		if (!response.ok) throw new RecipePackError("RECIPE_PACK_UNAVAILABLE");
		try {
			return await response.json();
		} catch (cause) {
			throw new RecipePackError(
				signal.aborted ? "RECIPE_PACK_UNAVAILABLE" : "RECIPE_PACK_INCOMPLETE",
				{ cause },
			);
		}
	}

	return (id) => {
		if (!ID.test(id))
			return Promise.reject(
				new Error(`Not a recipe id: ${JSON.stringify(id)}`),
			);
		const shared = requests.get(id);
		if (shared !== undefined) return shared;
		const pending = request(id);
		requests.set(id, pending);
		pending.catch(() => {
			if (requests.get(id) === pending) requests.delete(id);
		});
		return pending;
	};
}
