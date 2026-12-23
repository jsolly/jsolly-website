// The finished build the checks read: every file in the output directory (exact case, as
// Vercel serves it) and, for each HTML page, its element ids and the URLs it
// names. Read once and shared by every check.
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type DefaultTreeAdapterTypes,
	defaultTreeAdapter,
	parse,
} from "parse5";
import { markdownForPath } from "../../src/content/agent-pages.ts";
import { SITE_ORIGIN } from "../../src/content/constants.ts";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** The repository root, where the source data the checks compare against lives. */
export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
// Attributes whose value is one URL.
const URL_ATTRIBUTES = ["href", "src", "poster", "action", "data"] as const;
const WHITESPACE = /\s+/u;
const WHITESPACE_RUNS = /\s+/gu;
const INDEX_HTML = /index\.html$/u;

/** One URL a page names: the attribute it sits in and the URL it resolves to. */
interface Reference {
	readonly attribute: string;
	readonly url: URL;
}

/** One step of a page's visible breadcrumb trail; the current page has no link. */
export interface Crumb {
	readonly name: string;
	readonly href: string | null;
}

/** The first element in a page's body: its attributes and its text. */
interface Opening {
	readonly attributes: ReadonlyMap<string, string>;
	readonly text: string;
}

interface BuiltPage {
	readonly ids: ReadonlySet<string>;
	readonly references: readonly Reference[];
	/** Each <meta name> in the page, by name, with its content. */
	readonly meta: ReadonlyMap<string, string>;
	readonly opening: Opening | null;
	/** The text of each application/ld+json script, unparsed. */
	readonly jsonLd: readonly string[];
	/** The visible trail in nav[aria-label="Breadcrumb"], or null without one. */
	readonly breadcrumbs: readonly Crumb[] | null;
}

export interface BuiltSite {
	/** Every file under dist/, root-relative and exact-case. */
	readonly files: ReadonlySet<string>;
	/** Each HTML page by its file. */
	readonly pages: ReadonlyMap<string, BuiltPage>;
	/** The text of a file in dist/. */
	readonly text: (file: string) => Promise<string>;
}

/** The file a static host serves for a URL path: a path ending in / is its index.html. */
export function fileFor(pathname: string): string {
	const path = pathname.split("/").map(decodeURIComponent).join("/").slice(1);
	return path === "" || path.endsWith("/") ? `${path}index.html` : path;
}

/**
 * Whether the middleware answers `pathname` with a portfolio page's Markdown:
 * `/about.md` for the `/about` page, `/index.md` for `/`.
 */
export function middlewareMarkdown(pathname: string): boolean {
	if (!pathname.endsWith(".md")) return false;
	const key = pathname === "/index.md" ? "/" : pathname.slice(0, -".md".length);
	return markdownForPath(key, SITE_ORIGIN) !== null;
}

/** Whether the site serves `pathname`: a built file or a portfolio page's Markdown. */
export function serves(site: BuiltSite, pathname: string): boolean {
	return site.files.has(fileFor(pathname)) || middlewareMarkdown(pathname);
}

/** The URL a built file is served at: x/index.html is /x/. */
export function urlFor(file: string): URL {
	const path = file === "index.html" ? "" : file.replace(INDEX_HTML, "");
	return new URL(`/${path}`, SITE_ORIGIN);
}

function* elementsUnder(node: Node): Generator<Element> {
	if (!("childNodes" in node)) return;
	for (const child of node.childNodes) {
		if (!defaultTreeAdapter.isElementNode(child)) continue;
		yield child;
		yield* elementsUnder(child);
	}
}

const attribute = (element: Element, name: string): string | null =>
	element.attrs.find((entry) => !entry.prefix && entry.name === name)?.value ??
	null;

function textOf(node: Node): string {
	if (defaultTreeAdapter.isTextNode(node)) return node.value;
	if (!("childNodes" in node)) return "";
	return node.childNodes.map(textOf).join("");
}

const plainText = (node: Node) =>
	textOf(node).replace(WHITESPACE_RUNS, " ").trim();

function breadcrumbsOf(nav: Element, base: URL): Crumb[] {
	return [...elementsUnder(nav)].flatMap((element): Crumb[] => {
		if (element.tagName === "a") {
			const href = attribute(element, "href");
			return [
				{
					name: plainText(element),
					href: href === null ? null : new URL(href, base).href,
				},
			];
		}
		return attribute(element, "aria-current") === "page"
			? [{ name: plainText(element), href: null }]
			: [];
	});
}

// Parsed with scripting off, as a browser without JavaScript reads it, so
// <noscript> content counts; a <template>'s content is not part of the page.
function readPage(file: string, html: string): BuiltPage {
	const base = urlFor(file);
	const ids = new Set<string>();
	const references: Reference[] = [];
	const meta = new Map<string, string>();
	const jsonLd: string[] = [];
	let opening: Opening | null = null;
	let breadcrumbs: Crumb[] | null = null;
	for (const element of elementsUnder(
		parse(html, { scriptingEnabled: false }),
	)) {
		const id = attribute(element, "id");
		if (id) ids.add(id);
		const name = attribute(element, "name");
		if (element.tagName === "a" && name) ids.add(name);
		if (element.tagName === "meta" && name)
			meta.set(name, attribute(element, "content") ?? "");
		if (
			element.tagName === "script" &&
			attribute(element, "type") === "application/ld+json"
		)
			jsonLd.push(textOf(element));
		if (element.tagName === "body") {
			const first = element.childNodes.find(defaultTreeAdapter.isElementNode);
			if (first)
				opening = {
					attributes: new Map(first.attrs.map((a) => [a.name, a.value])),
					text: plainText(first),
				};
		}
		if (
			element.tagName === "nav" &&
			attribute(element, "aria-label") === "Breadcrumb"
		)
			breadcrumbs = breadcrumbsOf(element, base);
		const raws: { attribute: string; raw: string }[] = URL_ATTRIBUTES.flatMap(
			(where) => {
				const raw = attribute(element, where);
				return raw === null ? [] : [{ attribute: where, raw }];
			},
		);
		const srcset = attribute(element, "srcset");
		if (srcset !== null)
			for (const candidate of srcset.split(",")) {
				const [raw] = candidate.trim().split(WHITESPACE);
				if (raw) raws.push({ attribute: "srcset", raw });
			}
		for (const { attribute: where, raw } of raws) {
			const url = URL.parse(raw, base);
			if (url === null) throw new Error(`${file}: unparsable ${where} ${raw}`);
			references.push({ attribute: where, url });
		}
	}
	return { ids, references, meta, opening, jsonLd, breadcrumbs };
}

/** Reads the build output directory astro build has just finished writing. */
export async function readBuiltSite(dist: string): Promise<BuiltSite> {
	const entries = await readdir(dist, { recursive: true, withFileTypes: true });
	const files = new Set(
		entries
			.filter((entry) => entry.isFile())
			.map((entry) =>
				relative(dist, join(entry.parentPath, entry.name)).replaceAll(sep, "/"),
			),
	);
	if (!files.has("index.html")) throw new Error(`${dist} holds no index.html`);
	const text = (file: string) => readFile(join(dist, file), "utf8");
	const htmlFiles = [...files].filter((file) => file.endsWith(".html"));
	const pages = new Map(
		await Promise.all(
			htmlFiles.map(
				async (file) => [file, readPage(file, await text(file))] as const,
			),
		),
	);
	return { files, pages, text };
}
