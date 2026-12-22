// The native browse function: answers a no-JavaScript browse submission with
// the deployment's own library page, its cards filtered, searched and paged
// on the server.

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { preferredType } from "../../lib/accept-negotiate.js";
import { fieldsOf, isString } from "../../lib/guards.js";
import {
	type BrowsePagePath,
	browsePageCollection,
	isBrowsePagePath,
} from "../../lib/recipe-browse-route.js";
import { isReleaseId } from "../../lib/release-id.js";
import { parseBrowseParams } from "./recipe-browse.js";
import type { ReleaseDownload } from "./recipe-browse-download.js";
import {
	browseFragmentsFile,
	parseBrowseFragments,
} from "./recipe-browse-fragments.js";
import { renderBrowseHTML } from "./recipe-browse-html.js";
import { browseLibraryDownload } from "./recipe-browse-library.js";
import { browseSearchDownload } from "./recipe-browse-search.js";
import type { RecipeType } from "./types.js";

/**
 * Where a deployment keeps the files the function reads. The function names
 * each file; a request only chooses among the fixed library pages, and a
 * release download path comes from the deployment's own validated release.
 */
interface BrowseHandlerOptions {
	/** The built site. */
	readonly dist: string;
	/** The build's private card fragments. */
	readonly fragments: string;
	/** `MAINTENANCE_MODE=true`: every valid request answers 503 with its page's maintenance HTML. */
	readonly maintenance: boolean;
}

const HEADERS = Object.freeze({
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-store",
	// Filters are discovery variants, never separate search-index pages.
	"X-Robots-Tag": "noindex, follow",
	Vary: "Accept",
});
const ALLOW = Object.freeze({ Allow: "GET, HEAD" });
/** The longest query string a submission may carry. */
const MAX_SEARCH_LENGTH = 8192;
const UNAVAILABLE =
	"Recipe browsing is temporarily unavailable. Reload the collection to try again.";

/** `load`'s answer, loaded once on first use; a failed load is forgotten, so the next use retries it. */
function once<Value>(load: () => Promise<Value>): () => Promise<Value> {
	let loaded: Promise<Value> | undefined;
	return () => {
		if (!loaded) {
			const loading = load();
			loaded = loading;
			loading.catch(() => {
				if (loaded === loading) loaded = undefined;
			});
		}
		return loaded;
	};
}

/**
 * The browse function for one deployment. It reads the deployment's release,
 * downloads and card fragments once, on first use, and keeps them per
 * handler. A failed render logs one JSON `recipe-browse-error` line.
 */
export function createBrowseHandler({
	dist,
	fragments,
	maintenance,
}: BrowseHandlerOptions): (request: Request) => Promise<Response> {
	const read = (path: string) => readFile(path, "utf8");
	const readJson = async (path: string): Promise<unknown> =>
		JSON.parse(await read(path));
	const readPage = (path: BrowsePagePath) =>
		read(join(dist, path, "index.html"));
	const release = once(async () => {
		const { sha } = fieldsOf(await readJson(join(dist, "release.json")));
		if (!isReleaseId(sha))
			throw new Error("Recipe browse release is missing or invalid.");
		return sha;
	});
	const download = <Artifact>({ path, parse }: ReleaseDownload<Artifact>) =>
		once(async () => {
			const sha = await release();
			return parse(await readJson(join(dist, path(sha))), sha);
		});
	const library = download(browseLibraryDownload);
	const search = download(browseSearchDownload);
	const fragmentsOf = (collection: RecipeType) =>
		once(async () =>
			parseBrowseFragments(
				await readJson(join(fragments, browseFragmentsFile(collection))),
				await release(),
			),
		);
	const cards = {
		meal: fragmentsOf("meal"),
		smoothie: fragmentsOf("smoothie"),
	};

	async function renderPage(path: BrowsePagePath, url: URL): Promise<string> {
		const params = new URLSearchParams(url.searchParams);
		if (params.get("shuffle") === "1") {
			params.set("seed", randomBytes(8).toString("hex"));
			params.set("page", "1");
		}
		const { recipes } = await library();
		const parsed = parseBrowseParams(params, recipes);
		// Only a nonblank query needs the search download.
		const state = parsed.query.trim()
			? {
					...parsed,
					searchIndex: (await search()).index(parsed.settings.servings),
				}
			: parsed;
		const collection = browsePageCollection(path);
		const [html, collectionFragments] = await Promise.all([
			readPage(path),
			cards[collection](),
		]);
		return renderBrowseHTML(
			html,
			recipes,
			collection,
			state,
			collectionFragments.cards,
		);
	}

	return async (request) => {
		const url = new URL(request.url);
		const path = url.searchParams.get("path");
		const respond = (
			body: string,
			status = 200,
			extra: Readonly<Record<string, string>> = {},
		) =>
			new Response(request.method === "HEAD" ? null : body, {
				status,
				headers: { ...HEADERS, ...extra },
			});
		// Refusals in one order, so a request with several faults always
		// gets the same answer: unknown page 404, then method 405, then query
		// length 414, then Accept 406.
		if (!isBrowsePagePath(path))
			return respond("Unknown recipe collection.", 404);
		if (request.method !== "GET" && request.method !== "HEAD")
			return respond("Method not allowed.", 405, ALLOW);
		if (url.search.length > MAX_SEARCH_LENGTH)
			return respond("Recipe filters are too long.", 414);
		if (preferredType(request.headers.get("accept")) !== "text/html")
			return respond("This view requires HTML.", 406);
		try {
			if (maintenance) return respond(await readPage(path), 503);
			return respond(await renderPage(path, url));
		} catch (error) {
			const { code } = fieldsOf(error);
			console.error(
				JSON.stringify({
					event: "recipe-browse-error",
					message: "Recipe browsing could not render the deployed collection.",
					errorName: error instanceof Error ? error.name : "UnknownError",
					// Never the message, which can carry request text.
					errorCode: isString(code) ? code : undefined,
				}),
			);
			return respond(UNAVAILABLE, 503);
		}
	};
}
