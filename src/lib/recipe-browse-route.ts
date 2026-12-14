// Native recipe browsing: the library pages a no-JavaScript submission may
// browse, and where the routing middleware and the recipe service worker send
// one. Imports nothing, so the Edge and worker bundles stay small.

/** Each library page native browsing serves, with the collection it lists. */
const BROWSE_PAGES = {
	"/recipes/": "meal",
	"/recipes/meals/": "meal",
	"/recipes/smoothies/": "smoothie",
} as const;

/** A library page's path, as a browse submission's `path` parameter names it. */
export type BrowsePagePath = keyof typeof BROWSE_PAGES;

export const isBrowsePagePath = (path: string | null): path is BrowsePagePath =>
	path !== null && Object.hasOwn(BROWSE_PAGES, path);

/** The collection a library page lists. */
export const browsePageCollection = (
	path: BrowsePagePath,
): (typeof BROWSE_PAGES)[BrowsePagePath] => BROWSE_PAGES[path];

/**
 * The browse function's URL for an explicit native GET or HEAD submission
 * (`?browse=1`) on a library page, keeping the submission's parameters and
 * naming the page as `path`; `null` for every other request. Markdown
 * negotiation runs before this.
 */
export function recipeBrowseDestination(
	request: Pick<Request, "url" | "method">,
): URL | null {
	const url = new URL(request.url);
	if (
		(request.method !== "GET" && request.method !== "HEAD") ||
		!isBrowsePagePath(url.pathname) ||
		url.searchParams.get("browse") !== "1"
	)
		return null;
	const destination = new URL("/api/recipe-browse/", url);
	destination.search = url.search;
	destination.searchParams.set("path", url.pathname);
	return destination;
}
