// The site model and link checkers behind tests/built/internal-links.test.ts
// (plan §4.3). readSite reads a built dist/ once: every file path (exact
// case, from distFiles) and the text of every file the checks read, with each
// HTML page parsed once. The checkers are pure functions of that model:
//   (a) brokenReferences: same-origin references that do not resolve, or
//       whose #fragment names no id on the target page;
//   (b) legacyHostLinks: links and URL-bearing values on the old blog host;
//   (c) miscasedLinks: mixed-case routes named in another case;
//   (d) legacyRoots: root-anchored legacy paths.

import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createSatteriMarkdownProcessor } from "@astrojs/markdown-satteri";
import { globby } from "globby";
import { JSDOM } from "jsdom";
import {
	JSOLLY_ORIGIN,
	LEGACY_PROJECT,
	parseUrlMap,
} from "../../build/blogthedata-redirects.ts";
import { MARKDOWN_PATHS } from "../../src/content/agent-pages.ts";
import { markdownSiblingPath } from "../../src/lib/accept-negotiate.ts";
import { fieldsOf, isString } from "../../src/lib/guards.ts";
import {
	attribute,
	elementsUnder,
	foldedAttribute,
	type HtmlElement,
	isHtmlElement,
	parseHtml,
	textOf,
} from "./html-tree.ts";
import { DIST, distFileFor, distFiles } from "./pages.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
// Text the checks read; everything else in dist/ only has to exist.
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
	".css",
	".html",
	".js",
	".json",
	".md",
	".svg",
	".txt",
	".webmanifest",
	".xml",
]);
const JSON_EXTENSIONS: ReadonlySet<string> = new Set([".json", ".webmanifest"]);
// Attributes whose value is one URL, on any element.
const URL_ATTRIBUTES = [
	"action",
	"cite",
	"formaction",
	"href",
	"poster",
	"src",
	"xlink:href",
] as const;
// The pages the middleware answers with Markdown: the five portfolio pages'
// .md siblings (PA3), which have no file in dist/.
const MIDDLEWARE_PATHS: ReadonlySet<string> = new Set(
	MARKDOWN_PATHS.map(markdownSiblingPath),
);
// The search index's `text` is each post's body as plain text: the same prose
// and escaped code samples the post page renders as text, never a URL the
// site builds.
const SEARCH_INDEX = "blog/search-index.json";
const POST_TEXT_FIELD = "text";
// Plan §4.3 (d), root-anchored: the path starts a URL value, after a quote,
// "(", "=", whitespace, a backtick or an origin. `search-index` is listed
// before `search` so the old /search-index.json matches too (the plan's
// pattern only matched /search/ and /search.json).
const LEGACY_ROOT =
	/(?<=^|["'`(=\s]|blogthedata\.com|jsolly\.com)\/(?:post|category|all-posts|search-index|search|rss|atom|media|data|recipes-pwa|social)(?:\/|\.json)/gu;
// The feeds keep their legacy ids (plan §4.7, J8): the RSS guid of each
// pre-merge post, the Atom entry ids and the unchanged Atom feed id. Readers
// dedupe on them; they are ids, not links. Only these elements, with these
// exact forms, are allowlisted.
const LEGACY_POST_ID = /^https:\/\/www\.blogthedata\.com\/post\/[^/]+\/$/u;
const LEGACY_FEED_ID = "https://www.blogthedata.com/atom/";
const INDEX_HTML = /(?:^|\/)index\.html$/u;
const WHITESPACE = /\s+/u;
const ABSOLUTE_HTTP = /^https?:\/\//u;
const HTML_WHITESPACE = /[\t\n\f\r ]+/u;
// Attributes that hold prose for people, never a URL the page loads or links:
// alt text may quote a URL shown in a screenshot.
const PROSE_ATTRIBUTES: ReadonlySet<string> = new Set([
	"alt",
	"aria-description",
	"aria-label",
	"placeholder",
	"title",
]);
// Base URLs a document may not adopt; the document URL stays its base.
const REFUSED_BASE_SCHEMES: ReadonlySet<string> = new Set([
	"data:",
	"javascript:",
]);

/** One URL a file names, and the base it resolves against. */
interface Reference {
	/** Where the URL sits: an attribute name, or "manifest" for a manifest member. */
	readonly attribute: string;
	readonly raw: string;
	readonly base: string;
}

/** What the checks read from one HTML page (or a Markdown sibling, rendered). */
interface Page {
	readonly file: string;
	readonly ids: ReadonlySet<string>;
	readonly references: readonly Reference[];
	/** Every attribute value but references and prose, and every inline script, labelled. */
	readonly values: readonly string[];
	/** The absolute URL of each web app manifest the page links. */
	readonly manifests: readonly string[];
}

/** One built site, read once and shared by every check. */
export interface Site {
	/** Every file, root-relative and exact-case. */
	readonly files: ReadonlySet<string>;
	readonly pages: ReadonlyMap<string, Page>;
	/** Per file, the values (b) and (d) scan. */
	readonly values: ReadonlyMap<string, readonly string[]>;
	/** The text of every file the checks read, by file. */
	readonly texts: ReadonlyMap<string, string>;
	/** Each linked manifest's own references, by its URL. */
	readonly manifests: ReadonlyMap<string, readonly Reference[]>;
}

/** A URL on one of the old blog's `hosts`, with a scheme or protocol-relative. */
function legacyUrlPattern(hosts: readonly string[]): RegExp {
	const names = hosts
		.toSorted((a, b) => b.length - a.length)
		.map((text) => RegExp.escape(text))
		.join("|");
	// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- Every interpolated host or route is escaped with RegExp.escape before construction.
	return new RegExp(
		`(?:[a-z][a-z\\d+.-]*:)?//(?:[\\w-]+\\.)*(?:${names})(?![\\w.-])`,
		"iu",
	);
}

/** The URL a built file is served at: x/index.html is /x/. */
function pageUrl(file: string): URL {
	const path = file === "index.html" ? "" : file.replace(INDEX_HTML, "/");
	return new URL(`/${path}`, JSOLLY_ORIGIN);
}

/** The URLs in a srcset: each candidate is a URL and an optional descriptor. */
function srcsetUrls(value: string): string[] {
	return value.split(",").flatMap((candidate) => {
		const [url] = candidate.trim().split(WHITESPACE);
		return url ? [url] : [];
	});
}

/** An attribute's qualified name, so xlink:href stays distinct from href. */
const qualifiedName = ({
	prefix,
	name,
}: {
	readonly prefix?: string;
	readonly name: string;
}): string => (prefix ? `${prefix}:${name}` : name);

const qualifiedAttribute = (element: HtmlElement, name: string) =>
	element.attrs.find((entry) => qualifiedName(entry) === name)?.value ?? null;

/** The document's base URL: the first <base href>, when it parses and is allowed. */
function documentBase(elements: readonly HtmlElement[], url: URL): string {
	const href = elements
		.filter((element) => element.tagName === "base" && isHtmlElement(element))
		.map((element) => attribute(element, "href"))
		.find((value) => value !== null);
	if (href === undefined || href === null) return url.href;
	const base = URL.parse(href, url);
	return base === null || REFUSED_BASE_SCHEMES.has(base.protocol)
		? url.href
		: base.href;
}

/** The URL references `element` makes itself, before a base resolves them. */
function ownReferences(element: HtmlElement): Omit<Reference, "base">[] {
	const own: Omit<Reference, "base">[] = URL_ATTRIBUTES.flatMap((name) => {
		const raw = qualifiedAttribute(element, name);
		return raw === null ? [] : [{ attribute: name, raw }];
	});
	const srcset = attribute(element, "srcset");
	if (srcset !== null) {
		own.push(
			...srcsetUrls(srcset).map((raw) => ({ attribute: "srcset", raw })),
		);
	}
	const data = attribute(element, "data");
	if (element.tagName === "object" && data !== null) {
		own.push({ attribute: "data", raw: data });
	}
	const content = attribute(element, "content");
	if (element.tagName === "meta" && content && ABSOLUTE_HTTP.test(content)) {
		own.push({ attribute: "content", raw: content });
	}
	return own;
}

// HTML facts use the parsed document tree, excluding inert template contents.
// Keep XML below on an XML parser; HTML recovery rules do not apply to feeds.
function readPage(file: string, markup: string): Page {
	const url = pageUrl(file);
	const elements = [...elementsUnder(parseHtml(markup))];
	const base = documentBase(elements, url);
	const ids = new Set<string>();
	const references: Reference[] = [];
	const values: string[] = [];
	const manifests: string[] = [];
	for (const element of elements) {
		const id = attribute(element, "id");
		if (id) ids.add(id);
		const anchor = attribute(element, "name");
		if (element.tagName === "a" && isHtmlElement(element) && anchor) {
			ids.add(anchor);
		}
		const own = ownReferences(element);
		references.push(...own.map((reference) => ({ ...reference, base })));
		const referenced = new Set(own.map((reference) => reference.attribute));
		for (const entry of element.attrs) {
			const name = qualifiedName(entry);
			if (!(referenced.has(name) || PROSE_ATTRIBUTES.has(name))) {
				values.push(`${element.tagName}[${name}]: ${entry.value}`);
			}
		}
		if (element.tagName === "script") {
			const script = textOf(element);
			if (script !== "") values.push(`script: ${script}`);
		}
		const href = attribute(element, "href");
		const rel = foldedAttribute(element, "rel");
		if (
			element.tagName === "link" &&
			href !== null &&
			rel?.split(HTML_WHITESPACE).includes("manifest")
		) {
			manifests.push(new URL(href, base).href);
		}
	}
	return { file, ids, references, values, manifests };
}

/** A web app manifest's own references, resolved against its URL. */
function manifestReferences(manifest: unknown, href: string): Reference[] {
	const { id, start_url: start, scope, icons } = fieldsOf(manifest);
	const iconSources = Array.isArray(icons)
		? icons.map((icon: unknown) => {
				const { src } = fieldsOf(icon);
				return src;
			})
		: [];
	return [id, start, scope, ...iconSources]
		.filter(isString)
		.map((raw) => ({ attribute: "manifest", raw, base: href }));
}

/** Every string in a parsed JSON value, with the key it sits under. */
function jsonStrings(
	value: unknown,
	key: string | null = null,
): { key: string | null; value: string }[] {
	if (typeof value === "string") return [{ key, value }];
	if (Array.isArray(value)) {
		return value.flatMap((item: unknown) => jsonStrings(item, key));
	}
	if (typeof value === "object" && value !== null) {
		return Object.entries(value).flatMap(([name, item]: [string, unknown]) =>
			jsonStrings(item, name),
		);
	}
	return [];
}

/**
 * The text a JSON file can build a URL from: every string except the search
 * index's post bodies.
 */
function jsonValues(file: string, text: string): string[] {
	return jsonStrings(JSON.parse(text))
		.filter(({ key }) => !(file === SEARCH_INDEX && key === POST_TEXT_FIELD))
		.map(({ key, value }) => `${key ?? "(value)"}: ${value}`);
}

/** Whether an XML text node with `value` is one of the feeds' allowlisted legacy ids. */
function isLegacyId(element: Element, value: string): boolean {
	const parent = element.parentElement;
	if (element.localName === "guid" && parent?.localName === "item") {
		return (
			element.getAttribute("isPermaLink") === "false" &&
			LEGACY_POST_ID.test(value)
		);
	}
	if (element.localName !== "id") return false;
	if (parent?.localName === "entry") return LEGACY_POST_ID.test(value);
	return (
		parent?.localName === "feed" &&
		parent.parentElement === null &&
		value === LEGACY_FEED_ID
	);
}

/**
 * The attribute values and text of an XML file (a feed or sitemap), less the
 * allowlisted legacy ids.
 */
function xmlValues(text: string): string[] {
	const dom = new JSDOM(text, { contentType: "application/xml" });
	try {
		const { document, Node } = dom.window;
		const values: string[] = [];
		for (const element of document.querySelectorAll("*")) {
			for (const { name, value } of element.attributes) {
				values.push(`${element.localName}[${name}]: ${value}`);
			}
			for (const node of element.childNodes) {
				const value = node.nodeValue ?? "";
				const isText =
					node.nodeType === Node.TEXT_NODE ||
					node.nodeType === Node.CDATA_SECTION_NODE;
				if (isText && value.trim() && !isLegacyId(element, value)) {
					values.push(`${element.localName}: ${value}`);
				}
			}
		}
		return values;
	} finally {
		dom.window.close();
	}
}

/** One file of a built site: its text when the checks read it, else null. */
interface SiteEntry {
	readonly file: string;
	readonly text: string | null;
}

/**
 * The site model over `entries`: the exact-case file set, the parsed HTML
 * pages by file, every manifest's references, and per file the values (b)
 * and (d) scan. HTML text nodes are not values: prose and code samples may
 * name any URL as text.
 */
async function buildSite(entries: readonly SiteEntry[]): Promise<Site> {
	const markdown = await createSatteriMarkdownProcessor({
		syntaxHighlight: false,
		features: { gfm: false, smartPunctuation: false },
	});
	const pages = new Map<string, Page>();
	const values = new Map<string, readonly string[]>();
	const texts = new Map<string, string>();
	for (const { file, text } of entries) {
		if (text === null) continue;
		texts.set(file, text);
		const extension = extname(file);
		if (extension === ".html" || extension === ".md") {
			// Render and parse one page at a time. Parallel Markdown renders retain
			// every syntax tree until the suite ends.
			const markup =
				// biome-ignore lint/performance/noAwaitInLoops: Sequential rendering bounds syntax-tree memory on the CI runner.
				extension === ".md" ? (await markdown.render(text)).code : text;
			const page = readPage(file, markup);
			pages.set(file, page);
			values.set(file, page.values);
			await yieldToEventLoop();
		} else if (JSON_EXTENSIONS.has(extension)) {
			values.set(file, jsonValues(file, text));
		} else if (extension === ".xml") {
			values.set(file, xmlValues(text));
		} else {
			values.set(file, [text]);
		}
	}
	const manifests = new Map<string, readonly Reference[]>();
	for (const page of pages.values()) {
		for (const href of page.manifests) {
			const text = texts.get(distFileFor(new URL(href).pathname));
			if (manifests.has(href) || text === undefined) continue;
			manifests.set(href, manifestReferences(JSON.parse(text), href));
		}
	}
	return {
		files: new Set(entries.map(({ file }) => file)),
		pages,
		values,
		texts,
		manifests,
	};
}

/** Reads the built site under `root` into the model every check shares. */
export async function readSite(root = DIST): Promise<Site> {
	const files = await distFiles(root);
	return buildSite(
		await Promise.all(
			[...files].map(async (file) => ({
				file,
				text: TEXT_EXTENSIONS.has(extname(file))
					? await readFile(join(root, file), "utf8")
					: null,
			})),
		),
	);
}

/** Why a same-origin `url` does not resolve in `site`, or null when it does. */
function unresolved(site: Site, url: URL): string | null {
	let file: string;
	try {
		file = distFileFor(url.pathname);
	} catch {
		return "has a malformed percent escape";
	}
	if (!site.files.has(file)) {
		if (MIDDLEWARE_PATHS.has(url.pathname)) return null;
		// vercel.ts trailingSlash: the slashless form answers 308, not the page.
		return site.files.has(`${file}/index.html`)
			? "links a page without its trailing slash"
			: "has no file in dist/";
	}
	const fragment = url.hash.slice(1);
	const page = site.pages.get(file);
	// A fragment only names an element on an HTML page; #:~:text= is a text
	// directive, not an id.
	if (!fragment || fragment.startsWith(":~:") || page === undefined) {
		return null;
	}
	let id: string;
	try {
		id = decodeURIComponent(fragment);
	} catch {
		return "has a malformed percent escape in the fragment";
	}
	return page.ids.has(id) ? null : `has no id "${id}" on ${file}`;
}

/**
 * (a): every same-origin reference that does not resolve, as
 * "<file> <attribute>=<raw>: <why>".
 */
export function brokenReferences(site: Site): string[] {
	const references = [
		...[...site.pages.values()].flatMap((page) =>
			page.references.map((reference) => ({ ...reference, file: page.file })),
		),
		...[...site.manifests].flatMap(([href, list]) =>
			list.map((reference) => ({
				...reference,
				file: distFileFor(new URL(href).pathname),
			})),
		),
	];
	return references.flatMap(({ file, attribute: where, raw, base }) => {
		const url = URL.parse(raw, base);
		if (url === null) return [`${file} ${where}=${raw}: is not a URL`];
		if (url.origin !== JSOLLY_ORIGIN) return [];
		const problem = unresolved(site, url);
		return problem ? [`${file} ${where}=${raw}: ${problem}`] : [];
	});
}

/** The old blog's hosts, as its committed URL map lists them. */
export async function legacyHosts(): Promise<readonly string[]> {
	const urlMap = join(ROOT, LEGACY_PROJECT, "url-map.json");
	return parseUrlMap(await readFile(urlMap, "utf8")).meta.hosts;
}

/**
 * (b): every reference whose host is one of the old blog's `hosts`
 * ("<file> <attribute>=<url>"; a URL in another site's query, such as a speed
 * test of the old host, links that site), then every other value that carries
 * a URL on one of them ("<file> <where>: <value>").
 */
export function legacyHostLinks(
	site: Site,
	hosts: readonly string[],
): string[] {
	const legacyUrl = legacyUrlPattern(hosts);
	const onLegacyHost = (raw: string, base: string) => {
		const hostname = URL.parse(raw, base)?.hostname;
		return (
			hostname !== undefined &&
			hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`))
		);
	};
	const links = [...site.pages.values()].flatMap((page) =>
		page.references
			.filter(({ raw, base }) => onLegacyHost(raw, base))
			.map(({ attribute: where, raw }) => `${page.file} ${where}=${raw}`),
	);
	const values = [...site.values].flatMap(([file, list]) =>
		list
			.filter((value) => legacyUrl.test(value))
			.map((value) => `${file} ${value.slice(0, 160)}`),
	);
	return [...links, ...values];
}

/** The exact paths of the mixed-case routes for these slugs, by lowercase. */
export function mixedCaseRoutes(
	posts: readonly string[],
	categories: readonly string[],
): ReadonlyMap<string, string> {
	return new Map(
		[
			...posts.map((slug) => `/blog/${slug}`),
			...categories.map((slug) => `/blog/category/${slug}`),
		].map((path) => [path.toLowerCase(), path]),
	);
}

/** (c): every place a file names a mixed-case route in another case. */
export function miscasedLinks(
	site: Site,
	routes: ReadonlyMap<string, string>,
): string[] {
	const alternatives = [...routes.keys()]
		.toSorted((a, b) => b.length - a.length)
		.map((text) => RegExp.escape(text))
		.join("|");
	// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- Every interpolated host or route is escaped with RegExp.escape before construction.
	const pattern = new RegExp(`(?:${alternatives})(?![\\w-])`, "giu");
	return [...site.texts].flatMap(([file, text]) =>
		[...text.matchAll(pattern)].flatMap(([match]) => {
			const route = routes.get(match.toLowerCase());
			return route === match ? [] : [`${file}: ${match} (route ${route})`];
		}),
	);
}

/** (d): every legacy root path in `values`, as "<where>: <context>". */
export function legacyRoots(
	where: string,
	values: readonly string[],
): string[] {
	return values.flatMap((value) =>
		[...value.matchAll(LEGACY_ROOT)].map(
			({ index }) =>
				`${where}: ${value.slice(Math.max(0, index - 40), index + 40).trim()}`,
		),
	);
}

/**
 * The source files (d) holds to the same rule, as [file, [text]] pairs: the
 * code and data under src/, not the posts' Markdown ((a) to (c) check what it
 * renders) and not tests, whose fixtures model the old site's map on purpose.
 */
export async function sourceValues(): Promise<
	readonly (readonly [string, readonly string[]])[]
> {
	const files = await globby("src/**/*.{astro,css,js,json,mjs,svelte,ts}", {
		cwd: ROOT,
		ignore: ["**/*.test.*"],
	});
	return Promise.all(
		files
			.toSorted((a, b) => a.localeCompare(b, "en"))
			.map(
				async (file) =>
					[file, [await readFile(join(ROOT, file), "utf8")]] as const,
			),
	);
}
