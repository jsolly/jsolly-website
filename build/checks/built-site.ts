// The finished build the checks read: every file in the output directory (exact case, as
// Vercel serves it) and, for each HTML page, its element ids and the URLs it
// names. Read once and shared by every check.
import { glob, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type DefaultTreeAdapterTypes,
	defaultTreeAdapter,
	parse,
} from "parse5";
import { JSOLLY_ORIGIN } from "../blogthedata-redirects.ts";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** The repository root, where the source data the checks compare against lives. */
export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
// Attributes whose value is one URL.
const URL_ATTRIBUTES = ["href", "src", "poster", "action", "data"] as const;
const WHITESPACE = /\s+/u;
const INDEX_HTML = /index\.html$/u;

/** One URL a page names: the attribute it sits in and the URL it resolves to. */
interface Reference {
	readonly attribute: string;
	readonly url: URL;
}

interface BuiltPage {
	readonly ids: ReadonlySet<string>;
	readonly references: readonly Reference[];
	/** The page's robots meta directives, lowercased, or "" without one. */
	readonly robots: string;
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

/** The URL a built file is served at: x/index.html is /x/. */
export function urlFor(file: string): URL {
	const path = file === "index.html" ? "" : file.replace(INDEX_HTML, "");
	return new URL(`/${path}`, JSOLLY_ORIGIN);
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

// Parsed with scripting off, as a browser without JavaScript reads it, so
// <noscript> content counts; a <template>'s content is not part of the page.
function readPage(file: string, html: string): BuiltPage {
	const base = urlFor(file);
	const ids = new Set<string>();
	const references: Reference[] = [];
	let robots = "";
	for (const element of elementsUnder(
		parse(html, { scriptingEnabled: false }),
	)) {
		const id = attribute(element, "id");
		if (id) ids.add(id);
		const name = attribute(element, "name");
		if (element.tagName === "a" && name) ids.add(name);
		if (element.tagName === "meta" && name === "robots")
			robots = (attribute(element, "content") ?? "").toLowerCase();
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
	return { ids, references, robots };
}

/** Reads the build output directory astro build has just finished writing. */
export async function readBuiltSite(dist: string): Promise<BuiltSite> {
	const files = new Set(
		await Array.fromAsync(glob("**/*", { cwd: dist, withFileTypes: false })),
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
