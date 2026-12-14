// What a built recipe page, script or stylesheet names, and the site path each
// name resolves to. Pure: every function reads only the text it is handed.
// pwa-build.ts follows these references through the built site to assemble
// the app shell and each recipe's offline bundle.
import {
	type DefaultTreeAdapterTypes,
	defaultTreeAdapter,
	parse,
} from "parse5";
import { PWA_FILES_PATH } from "../../src/components/recipes/constants.ts";

/** One URL as a file writes it, and the site path of that file, which the URL resolves against. */
export interface Reference {
	readonly value: string;
	readonly base: string;
}

/** What one built page names, and whether it links the recipe app's manifest. */
export interface PageReferences {
	/**
	 * In document order within each kind: src/href resources, then srcset
	 * candidates, then island modules. The first recipe image is the
	 * illustration a saved recipe keeps.
	 */
	readonly references: readonly Reference[];
	readonly linksApp: boolean;
}

/**
 * Which module specifiers a script contributes. The app shell installs only
 * what loads statically; an offline save also follows every quoted asset, so
 * lazy chunks a saved page may import later are saved with it.
 */
export type ScriptGraph = "static" | "dynamic";

export const APP_MANIFEST = `${PWA_FILES_PATH}manifest.webmanifest`;

// Any origin works: it only resolves relative URLs to same-site paths.
const BASE = "https://recipe.invalid";
const LINK_RESOURCES: ReadonlySet<string> = new Set([
	"stylesheet",
	"modulepreload",
	"manifest",
	"apple-touch-icon",
	"icon",
]);
// Files a script or stylesheet names, each as the pattern's `path` group:
// quoted script, style and font paths (the minifier quotes some strings with
// backticks) and CSS url()s.
const QUOTED_ASSET =
	/["'`](?<path>[\w@%./-]+\.(?:js|css|woff2?)(?:\?[^"'`\s()<>]*)?)["'`]/gu;
const STATIC_IMPORT =
	/\b(?:import|export)\s*(?:[^;"'`()]*?\bfrom\s*)?["'`](?<path>[\w@%./-]+\.js(?:\?[^"'`\s()<>]*)?)["'`]/gu;
const CSS_URL = /url\(["']?(?<path>[^\s)"']+)["']?\)/gu;
const WHITESPACE = /\s+/u;
/** A ".." segment, literal or percent-encoded, in the path a URL writes. */
const PARENT_SEGMENT = /(?:^|[/\\])(?:\.|%2e){2}(?:[/\\]|$)/iu;
const QUERY_OR_FRAGMENT = /[?#]/u;
const SCRIPT_OR_STYLE = /\.(?:js|css)$/u;

type Element = DefaultTreeAdapterTypes.Element;

function attributesOf(element: Element): ReadonlyMap<string, string> {
	return new Map(
		defaultTreeAdapter
			.getAttrList(element)
			.map(({ name, value, prefix }) => [
				prefix ? `${prefix}:${name}` : name,
				value,
			]),
	);
}

/** Every element under `node` in document order, skipping inert template contents. */
function* elementsUnder(
	node: DefaultTreeAdapterTypes.ParentNode,
): Generator<Element> {
	for (const child of defaultTreeAdapter.getChildNodes(node)) {
		if (!defaultTreeAdapter.isElementNode(child)) continue;
		yield child;
		yield* elementsUnder(child);
	}
}

/**
 * The URLs the built page at site path `page` loads, read as a browser with
 * scripting disabled parses it, so the fallback stylesheets inside
 * <noscript> count.
 */
export function pageReferences(html: string, page: string): PageReferences {
	const resources: string[] = [];
	const candidates: string[] = [];
	const islands: string[] = [];
	let linksApp = false;
	for (const element of elementsUnder(
		parse(html, { scriptingEnabled: false }),
	)) {
		const tag = defaultTreeAdapter.getTagName(element);
		const attributes = attributesOf(element);
		const rel = attributes.get("rel")?.toLowerCase();
		const isLink = tag === "link" && rel !== undefined;
		const resourceLink =
			isLink &&
			(LINK_RESOURCES.has(rel) ||
				(rel === "alternate" &&
					attributes.get("type")?.toLowerCase() === "text/markdown"));
		const resource =
			attributes.get("src") ??
			(resourceLink ? attributes.get("href") : undefined);
		if (resource) resources.push(resource);
		for (const candidate of attributes.get("srcset")?.split(",") ?? []) {
			const [url] = candidate.trim().split(WHITESPACE);
			if (url) candidates.push(url);
		}
		if (tag === "astro-island") {
			for (const name of ["component-url", "renderer-url"]) {
				const url = attributes.get(name);
				if (url) islands.push(url);
			}
		}
		if (isLink && rel === "manifest" && attributes.get("href") === APP_MANIFEST)
			linksApp = true;
	}
	return {
		references: [...resources, ...candidates, ...islands].map((value) => ({
			value,
			base: page,
		})),
		linksApp,
	};
}

function capturedPaths(source: string, pattern: RegExp): string[] {
	return [...source.matchAll(pattern)].map((match) => {
		const { path } = match.groups ?? {};
		if (path === undefined)
			throw new TypeError(`${pattern.source} matched without a path`);
		return path;
	});
}

/** The URLs the script or stylesheet at site path `path` names; none for any other file. */
export function fileReferences(
	path: string,
	contents: Uint8Array,
	graph: ScriptGraph,
): Reference[] {
	if (!SCRIPT_OR_STYLE.test(path)) return [];
	const source = new TextDecoder().decode(contents);
	return [
		...capturedPaths(
			source,
			graph === "dynamic" ? QUOTED_ASSET : STATIC_IMPORT,
		),
		...capturedPaths(source, CSS_URL),
	].map((value) => ({ value, base: path }));
}

/**
 * The same-site path `reference` names, or null for another origin, Vercel's
 * runtime telemetry or a query the build did not generate. A generated asset
 * carries exactly the `?dpl=` pin `assetPin` names, since the pin identifies
 * the same bytes the snapshot verifies by path; any other pin throws. So does
 * a same-site path that climbs by a ".." segment, which no built file writes:
 * the build follows only paths it can see stay inside the site.
 */
export function sitePath(
	{ value, base }: Reference,
	assetPin: string | undefined,
): string | null {
	// Vite preload dependency tables use build-root paths without a leading slash.
	const url = new URL(
		value.startsWith("_astro/") ? `/${value}` : value,
		`${BASE}${base}`,
	);
	if (url.origin !== BASE) return null;
	const [written = ""] = value.split(QUERY_OR_FRAGMENT, 1);
	if (PARENT_SEGMENT.test(written))
		throw new Error(
			`pwa-build: ${base} names ${value}, which climbs by a ".." segment`,
		);
	// Vercel serves telemetry at runtime; it is neither a built asset nor
	// needed to cook offline, so no verified snapshot may hold it.
	if (url.pathname.startsWith("/_vercel/speed-insights/")) return null;
	if (!url.search) return url.pathname;
	const { searchParams } = url;
	if (
		!url.pathname.startsWith("/_astro/") ||
		searchParams.size !== 1 ||
		!searchParams.has("dpl")
	)
		return null;
	if (searchParams.get("dpl") !== assetPin)
		throw new Error(
			`pwa-build: generated asset has an unexpected deployment pin: ${value}`,
		);
	return url.pathname;
}
