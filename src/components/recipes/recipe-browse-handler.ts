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
import { isReleaseId, type ReleaseId } from "../../lib/release-id.js";
import { parseBrowseParams } from "./recipe-browse.js";
import type { ReleaseDownload } from "./recipe-browse-download.js";
import {
	browseFragmentsFile,
	parseBrowseFragments,
} from "./recipe-browse-fragments.js";
import { renderBrowseHTML } from "./recipe-browse-html.js";
import { browseLibraryDownload } from "./recipe-browse-library.js";
import {
	browseLibraryState,
	browseSearchDownload,
} from "./recipe-browse-search.js";

/**
 * Where a deployment keeps the files the function reads. The function names
 * each file; a request only chooses among the fixed library pages, and a
 * release download path comes from the deployment's own validated release.
 */
export interface BrowseHandlerOptions {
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
	"X-Robots-Tag": "noindex, follow",
	Vary: "Accept",
});
const ALLOW = Object.freeze({ Allow: "GET, HEAD" });
/** The longest query string a submission may carry. */
const MAX_SEARCH_LENGTH = 8192;
const STACK_FRAME = /^\s+at /u;
const STACK_QUERY = /[?#].*$/u;
const UNAVAILABLE =
	"Recipe browsing is temporarily unavailable. Reload the collection to try again.";

function parseRelease(text: string): ReleaseId {
	const { sha } = fieldsOf(JSON.parse(text));
	if (!isReleaseId(sha))
		throw new Error("Recipe browse release is missing or invalid.");
	return sha;
}

/**
 * Loads the current release's download once, sharing the pending load between
 * concurrent requests. It keeps only the latest release, so a new release
 * replaces the old one's download, and forgets a failed load so the next
 * request retries it.
 */
function releaseCache<Artifact>(
	read: (path: string) => Promise<string>,
	download: ReleaseDownload<Artifact>,
): (release: ReleaseId) => Promise<Artifact> {
	let latest: { release: ReleaseId; load: Promise<Artifact> } | undefined;
	return (release) => {
		if (latest?.release === release) return latest.load;
		const load = read(download.path(release)).then((text) =>
			download.parse(JSON.parse(text), release),
		);
		const entry = { release, load };
		latest = entry;
		// Eviction only: callers still receive `load` and see its rejection.
		load.catch(() => {
			if (latest === entry) latest = undefined;
		});
		return load;
	};
}

/**
 * The log line for a failed render: the error's name, its system code and up
 * to twelve stack frames without query strings, never its message, which can
 * carry request text.
 */
function failureEvent(error: unknown): string {
	const { code } = fieldsOf(error);
	const stack =
		error instanceof Error && typeof error.stack === "string"
			? error.stack
					.split("\n")
					.slice(1)
					.filter((line) => STACK_FRAME.test(line))
					.map((line) => line.replace(STACK_QUERY, ""))
					.slice(0, 12)
			: [];
	return JSON.stringify({
		event: "recipe-browse-error",
		message: "Recipe browsing could not render the deployed collection.",
		errorName: error instanceof Error ? error.name : "UnknownError",
		errorCode: isString(code) ? code : undefined,
		stack,
	});
}

/**
 * The browse function for one deployment. Each handler keeps its own parsed
 * downloads, so two handlers never share state. A failed render logs one JSON
 * `recipe-browse-error` line.
 */
export function createBrowseHandler({
	dist,
	fragments,
	maintenance,
}: BrowseHandlerOptions): (request: Request) => Promise<Response> {
	const read = (path: string) => readFile(path, "utf8");
	const readPage = (path: BrowsePagePath) =>
		read(join(dist, path, "index.html"));
	const readDownload = (path: string) => read(join(dist, path));
	const library = releaseCache(readDownload, browseLibraryDownload);
	const search = releaseCache(readDownload, browseSearchDownload);

	async function renderPage(path: BrowsePagePath, url: URL): Promise<string> {
		const release = parseRelease(await read(join(dist, "release.json")));
		const params = new URLSearchParams(url.searchParams);
		if (params.get("shuffle") === "1") {
			params.set("seed", randomBytes(8).toString("hex"));
			params.set("page", "1");
		}
		const { recipes } = await library(release);
		const parsed = parseBrowseParams(params, recipes);
		const state = browseLibraryState(
			parsed.query.trim() ? await search(release) : null,
			parsed,
		);
		const collection = browsePageCollection(path);
		const [html, cards] = await Promise.all([
			readPage(path),
			read(join(fragments, browseFragmentsFile(collection))).then((text) =>
				parseBrowseFragments(JSON.parse(text), release),
			),
		]);
		return renderBrowseHTML(
			html,
			recipes,
			collection,
			state,
			cards.cards[state.settings.servings],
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
			console.error(failureEvent(error));
			return respond(UNAVAILABLE, 503);
		}
	};
}
