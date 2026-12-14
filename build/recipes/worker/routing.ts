// Which fetches the recipe worker answers, and from which cache key: the
// decision depends only on the request, the worker's origin and the shell's
// asset list.
import {
	markdownSiblingPath,
	preferredType,
} from "../../../src/lib/accept-negotiate.ts";
import { recipeBrowseDestination } from "../../../src/lib/recipe-browse-route.ts";
import type { AssetDigests } from "./config.ts";
import { recipePageId } from "./saved-registry.ts";

/**
 * Dynamic browse data is never an offline asset. Owning its fetches would let
 * a slow backend keep an outgoing worker alive during an update, so these
 * prefixes always go to the network, before the worker starts where the
 * browser supports static routes.
 */
export const NETWORK_ONLY_PREFIXES = [
	"/recipes/data/summaries/",
	"/recipes/data/search/",
] as const;

export type Route =
	/** Leave the request to the browser: the worker does not answer it. */
	| { readonly kind: "network" }
	/** A page neither of whose representations the request accepts. */
	| { readonly kind: "not-acceptable" }
	/** Answer from storage, falling back to the network, by the snapshot path `key`. */
	| { readonly kind: "snapshot"; readonly key: string };

const NETWORK: Route = { kind: "network" };

/**
 * The route for `request` in a worker whose shell holds `assets`. Canonical
 * page URLs negotiate HTML or Markdown first: saved recipe pages outlive the
 * current release's asset list, so their URL shape decides too.
 */
export function routeRequest(request: Request, assets: AssetDigests): Route {
	const { method, mode } = request;
	const url = new URL(request.url);
	const accept = request.headers.get("accept");
	if (
		(method !== "GET" && method !== "HEAD") ||
		url.origin !== location.origin ||
		url.pathname === "/release.json" ||
		NETWORK_ONLY_PREFIXES.some((prefix) => url.pathname.startsWith(prefix)) ||
		(recipeBrowseDestination({ url: url.href, method }) !== null &&
			preferredType(accept) === "text/html")
	)
		return NETWORK;
	let key = url.pathname;
	if (
		key.endsWith("/") &&
		(assets.has(key) || recipePageId(key) !== undefined)
	) {
		const chosen = preferredType(accept);
		if (chosen === null) return { kind: "not-acceptable" };
		if (chosen === "text/markdown") key = markdownSiblingPath(key);
	}
	if (mode === "navigate" && !key.endsWith("/") && !key.endsWith(".md"))
		return NETWORK;
	return { kind: "snapshot", key };
}

export type OfflineFallback = "saved-library" | "placeholder-image" | null;

/** What the worker serves for snapshot `key` once storage and the network both failed. */
export function offlineFallback(
	key: string,
	navigation: boolean,
): OfflineFallback {
	if (navigation && key.startsWith("/recipes/") && key.endsWith("/"))
		return "saved-library";
	if (key === "/blog/media/default.webp") return "placeholder-image";
	return null;
}
