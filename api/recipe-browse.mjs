import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseBrowseParams } from "../src/components/recipes/recipe-browse.js";
import { renderBrowseHTML } from "../src/components/recipes/recipe-browse-html.js";
import {
	browseLibraryPath,
	parseBrowseLibrary,
} from "../src/components/recipes/recipe-browse-library.js";
import {
	browseLibraryState,
	browseSearchPath,
	parseBrowseSearch,
} from "../src/components/recipes/recipe-browse-search.js";
import { preferredType } from "../src/lib/accept-negotiate.js";
import { isReleaseId } from "../src/lib/release-id.js";

const libraries = new Map();
function deployedLibrary(root, release, search = false) {
	const path = join(
		dirname(root),
		search ? browseSearchPath(release) : browseLibraryPath(release),
	);
	if (!libraries.has(path)) {
		const pending = readFile(path, "utf8").then((json) =>
			(search ? parseBrowseSearch : parseBrowseLibrary)(
				JSON.parse(json),
				release,
			),
		);
		libraries.set(path, pending);
		pending.catch(() => {
			if (libraries.get(path) === pending) libraries.delete(path);
		});
	}
	return libraries.get(path);
}

const STACK_FRAME = /^\s+at /u;
const STACK_QUERY = /[?#]/u;
const PAGES = new Map([
	["/recipes/", { file: "index.html", collection: "meal" }],
	["/recipes/meals/", { file: "meals/index.html", collection: "meal" }],
	[
		"/recipes/smoothies/",
		{ file: "smoothies/index.html", collection: "smoothie" },
	],
]);
const HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-store",
	"X-Robots-Tag": "noindex, follow",
	Vary: "Accept",
};

/** Only deployment-owned templates are read; no request host or path becomes a fetch/file URL. */
export async function browseResponse(
	request,
	root = join(process.cwd(), "dist/recipes"),
	fragmentRoot = join(process.cwd(), ".recipe-browse"),
) {
	const url = new URL(request.url);
	const page = PAGES.get(url.searchParams.get("path"));
	const respond = (body, status = 200, extraHeaders = {}) =>
		new Response(request.method === "HEAD" ? null : body, {
			status,
			headers: { ...HEADERS, ...extraHeaders },
		});
	if (!page) return respond("Unknown recipe collection.", 404);
	if (!["GET", "HEAD"].includes(request.method))
		return respond("Method not allowed.", 405, { Allow: "GET, HEAD" });
	if (url.search.length > 8192)
		return respond("Recipe filters are too long.", 414);
	if (preferredType(request.headers.get("accept")) !== "text/html")
		return respond("This view requires HTML.", 406);
	try {
		if (process.env.MAINTENANCE_MODE === "true")
			return respond(await readFile(join(root, page.file), "utf8"), 503);
		const { sha: release } = JSON.parse(
			await readFile(join(dirname(root), "release.json"), "utf8"),
		);
		if (!isReleaseId(release))
			throw new Error("Recipe browse release is missing or invalid.");
		const params = new URLSearchParams(url.searchParams);
		if (params.get("shuffle") === "1") {
			params.set("seed", randomBytes(8).toString("hex"));
			params.set("page", "1");
		}
		const library = await deployedLibrary(root, release);
		const recipes = library.recipes;
		const parsed = parseBrowseParams(params, recipes);
		const state = browseLibraryState(
			parsed.query.trim() ? await deployedLibrary(root, release, true) : null,
			parsed,
		);
		const [html, artifact] = await Promise.all([
			readFile(join(root, page.file), "utf8"),
			readFile(join(fragmentRoot, `${page.collection}.json`), "utf8").then(
				JSON.parse,
			),
		]);
		if (artifact.release !== release)
			throw new Error("Recipe browse fragments belong to another release.");
		return respond(
			renderBrowseHTML(
				html,
				recipes,
				page.collection,
				state,
				artifact.cards[state.settings.servings],
			),
		);
	} catch (error) {
		const stack =
			error instanceof Error && typeof error.stack === "string"
				? error.stack
						.split("\n")
						.slice(1)
						.filter((line) => STACK_FRAME.test(line))
						.map((line) => line.split(STACK_QUERY)[0])
						.slice(0, 12)
				: [];
		console.error(
			JSON.stringify({
				event: "recipe-browse-error",
				message: "Recipe browsing could not render the deployed collection.",
				errorName: error instanceof Error ? error.name : "UnknownError",
				errorCode:
					error && typeof error === "object" && typeof error.code === "string"
						? error.code
						: undefined,
				stack,
			}),
		);
		return respond(
			"Recipe browsing is temporarily unavailable. Reload the collection to try again.",
			503,
		);
	}
}

export default { fetch: (request) => browseResponse(request) };
