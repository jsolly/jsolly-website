// The static Markdown sibling of each blog and recipe page Astro published:
// `/blog/<slug>/` gets `/blog/<slug>.md`. Converting a page is pure; only
// writeMarkdownSiblings reads and writes the build output. The route
// manifest records route-to-file pairs, never bodies.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { escapeAttribute } from "entities";
import { JSDOM } from "jsdom";
import TurndownService from "turndown";
import { isRecipeType } from "../src/components/recipes/guards.ts";
import { loadRecipeLibrary } from "../src/components/recipes/recipe-data.server.ts";
import {
	documentMarkdown,
	recipeDocument,
} from "../src/components/recipes/recipe-export.ts";
import { retirementMarkdown } from "../src/components/recipes/recipe-publication.ts";
import retiredRecipes from "../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import type { Recipe, RecipeType } from "../src/components/recipes/types.ts";
import {
	maintenanceMarkdown,
	withSiteSearch,
} from "../src/content/agent-pages.ts";
import { isArrayOf, isRecord } from "../src/lib/guards.ts";

const ORIGIN = "https://www.jsolly.com";
const SECTIONS = ["/blog/", "/recipes/"];
const TRAILING_SLASHES = /\/+$/u;
const COMPLEX = "table, iframe, video, pre";
const RECIPE_QUERY_NOTE =
	"This is the canonical four-serving recipe with ingredient measurement equivalents shown together. Servings, optional sides and filters are browser controls on the HTML page; query parameters do not change this static Markdown document.";
const BROWSER_CONTROLS_NOTE =
	"Search, pagination and recipe filters run in the HTML page's browser controls. This static representation describes the default page; query parameters do not run those controls.";

/** A recipe page kept only to point readers at keto alternatives. */
interface RetiredRecipe {
	readonly id: string;
	readonly title: string;
	readonly type: RecipeType;
	readonly replacementId: string | null;
}

/** What a page's sibling is made from besides its own HTML, keyed by route (`/recipes/<id>/`). */
export interface SiblingContext {
	/** The maintenance build: every sibling is the maintenance notice. */
	readonly maintenance: boolean;
	readonly recipes: ReadonlyMap<string, Recipe>;
	readonly retired: ReadonlyMap<string, RetiredRecipe>;
}

/** A published page key and its sibling's path, as the route manifest lists them. */
type MarkdownRoute = readonly [key: string, sibling: string];

type Entity = Readonly<Record<string, unknown>>;

const recipeRoute = (id: string) => `/recipes/${id}/`;
const anchor = (id: string) => `<a id="${escapeAttribute(id)}"></a>`;

function retiredRecipe({
	id,
	title,
	type,
	replacementId,
}: (typeof retiredRecipes)[number]): RetiredRecipe {
	if (!isRecipeType(type)) {
		throw new Error(`Retired recipe ${id} has unknown type ${type}`);
	}
	return { id, title, type, replacementId };
}

/** The production context: the build's maintenance switch and the committed recipe registries. */
export function siblingContext(maintenance: boolean): SiblingContext {
	return {
		maintenance,
		recipes: new Map(
			loadRecipeLibrary().recipes.map((recipe) => [
				recipeRoute(recipe.id),
				recipe,
			]),
		),
		retired: new Map(
			retiredRecipes.map((entry) => [
				recipeRoute(entry.id),
				retiredRecipe(entry),
			]),
		),
	};
}

/**
 * The Markdown file for the page published at `route` as `html`, ending with
 * the site's Search section exactly once. A maintenance build gets the
 * maintenance notice, a recipe its canonical four-serving document, a retired
 * recipe its retirement notice and any other page its converted content.
 */
export function siblingMarkdown(
	route: string,
	html: string,
	{ maintenance, recipes, retired }: SiblingContext,
): string {
	if (maintenance) return withSiteSearch(maintenanceMarkdown(ORIGIN));
	const recipe = recipes.get(route);
	if (recipe) return withSiteSearch(recipeMarkdown(route, recipe));
	const retirement = retired.get(route);
	if (retirement) return withSiteSearch(retirementMarkdown(retirement));
	const page = pageMarkdown(html);
	return withSiteSearch(
		route === "/blog/search/" || route.startsWith("/recipes/")
			? `${page}\n${BROWSER_CONTROLS_NOTE}\n`
			: page,
	);
}

function recipeMarkdown(route: string, recipe: Recipe): string {
	const { image } = recipe;
	const illustration = `<figure><img src="${escapeAttribute(new URL(image.src, ORIGIN).href)}" alt="${escapeAttribute(image.alt)}"><figcaption>${escapeAttribute(image.caption)}</figcaption></figure>`;
	return `${anchor(recipe.id)}\n\n${illustration}\n\n${documentMarkdown(recipeDocument(recipe))}\nCanonical page: ${ORIGIN}${route}\n\n${RECIPE_QUERY_NOTE}\n`;
}

/**
 * Converts a published page to Markdown: its article (or else its main
 * content) without UI controls, with absolute destinations, the HTML's own
 * fragment ids as explicit anchors and authored tables, embeds and code kept
 * as HTML. Frontmatter carries the canonical URL, title and description, and
 * for a BlogPosting its author and dates. Throws on a page without a
 * canonical URL, main content or description, or a BlogPosting whose author
 * or dates do not resolve.
 */
export function pageMarkdown(html: string): string {
	const dom = new JSDOM(html);
	try {
		return publishedMarkdown(dom.window.document);
	} finally {
		dom.window.close();
	}
}

// Reads every fact from `document` before converting, because the conversion
// edits the document in place.
function publishedMarkdown(document: Document): string {
	const canonical = document
		// biome-ignore lint/security/noSecrets: CSS selector, not a credential.
		.querySelector('link[rel="canonical"]')
		?.getAttribute("href");
	const main = document.querySelector("main");
	if (!canonical || !main) {
		throw new Error("Markdown page needs canonical URL and main content");
	}
	const description = document
		// biome-ignore lint/security/noSecrets: CSS selector, not a credential.
		.querySelector('meta[name="description"]')
		?.getAttribute("content");
	if (typeof description !== "string") {
		throw new Error(`Markdown page needs a description: ${canonical}`);
	}
	const posting = blogPosting(structuredData(document), canonical);
	const content =
		[...main.querySelectorAll("article")].find(
			(article) => article.querySelector(".article-body") !== null,
		) ?? main;
	prepareContent(content, new URL(canonical));
	const metadata = {
		canonical,
		title: content.querySelector("h1")?.textContent?.trim() ?? document.title,
		description,
		...posting,
	};
	const frontmatter = Object.entries(metadata).map(
		([key, value]) => `${key}: ${JSON.stringify(value)}`,
	);
	return `---\n${frontmatter.join("\n")}\n---\n\n${converter().turndown(content)}\n`;
}

// Drops UI controls, makes destinations absolute against `page` and moves
// each fragment id outside complex content onto an empty anchor before its
// element, because Markdown heading sluggers differ between readers.
function prepareContent(content: HTMLElement, page: URL): void {
	for (const element of content.querySelectorAll(
		"script, style, noscript, button, form, .heading-link, .share-actions, [hidden]",
	)) {
		element.remove();
	}
	for (const element of content.querySelectorAll("[href], [src], [poster]")) {
		for (const name of ["href", "src", "poster"]) {
			const value = element.getAttribute(name);
			if (value) element.setAttribute(name, new URL(value, page).href);
		}
	}
	for (const element of content.querySelectorAll("[id]")) {
		if (element.closest(COMPLEX)) continue;
		const marker = content.ownerDocument.createElement("a");
		marker.id = element.id;
		element.before(marker);
		element.removeAttribute("id");
	}
}

function converter(): TurndownService {
	return new TurndownService({
		headingStyle: "atx",
		bulletListMarker: "-",
		codeBlockStyle: "fenced",
		// Turndown marks each node it converts with `isBlock`.
		blankReplacement: (_content, node) => {
			if (node.id) return anchor(node.id);
			return "isBlock" in node && node.isBlock === true ? "\n\n" : "";
		},
	})
		.addRule("fragmentAnchor", {
			filter: (node) =>
				node.nodeName === "A" && node.id !== "" && !node.getAttribute("href"),
			replacement: (_content, node) => `\n\n${anchor(node.id)}\n\n`,
		})
		.addRule("authoredComplexContent", {
			// Tables may span cells and code may hold significant whitespace;
			// keeping their HTML avoids a lossy reconstruction.
			filter: ["table", "iframe", "video", "pre"],
			replacement: (_content, node) => `\n\n${node.outerHTML}\n\n`,
		});
}

// Every JSON-LD entity on the page, each `@graph` flattened into its members.
function structuredData(document: Document): readonly Entity[] {
	return [
		...document.querySelectorAll('script[type="application/ld+json"]'),
	].flatMap((script) => {
		const value: unknown = JSON.parse(script.textContent ?? "");
		if (!isRecord(value)) throw new Error("JSON-LD must be an object");
		const graph = value["@graph"];
		if (graph === undefined) return [value];
		if (!isArrayOf(graph, isRecord)) {
			throw new Error("JSON-LD @graph must be a list of objects");
		}
		return graph;
	});
}

// The page's BlogPosting author and dates, or nothing on a page without a
// BlogPosting.
function blogPosting(
	entities: readonly Entity[],
	canonical: string,
): { author: string; published: string; updated: string } | undefined {
	const posting = entities.find((entity) => entity["@type"] === "BlogPosting");
	if (!posting) return undefined;
	const { author, datePublished, dateModified } = posting;
	const name = authorName(author, entities);
	if (typeof name !== "string") {
		throw new Error(`BlogPosting author is unresolved on ${canonical}`);
	}
	if (typeof datePublished !== "string" || typeof dateModified !== "string") {
		throw new Error(`BlogPosting dates are missing on ${canonical}`);
	}
	return { author: name, published: datePublished, updated: dateModified };
}

// An inline author's name, or else the name of the entity the author's `@id`
// links to.
function authorName(author: unknown, entities: readonly Entity[]): unknown {
	if (!isRecord(author)) return undefined;
	const { name, "@id": id } = author;
	if (name !== undefined || typeof id !== "string") return name;
	const linked = entities.find((entity) => entity["@id"] === id);
	if (linked === undefined) return undefined;
	const { name: linkedName } = linked;
	return linkedName;
}

/**
 * Writes the sibling of every blog and recipe page in `routes` (each
 * `/path/`, its HTML at `<path>/index.html` under `dist`) and returns the
 * manifest pairs. A sibling that already exists fails the build rather than
 * being overwritten.
 */
export function writeMarkdownSiblings(
	dist: string,
	routes: readonly string[],
	context: SiblingContext,
): Promise<MarkdownRoute[]> {
	return Promise.all(
		routes
			.filter((route) => SECTIONS.some((section) => route.startsWith(section)))
			.map(async (route): Promise<MarkdownRoute> => {
				const key = route.replace(TRAILING_SLASHES, "");
				const sibling = `${key}.md`;
				const html = await readFile(join(dist, route, "index.html"), "utf8");
				await writeFile(
					join(dist, sibling),
					siblingMarkdown(route, html, context),
					{ flag: "wx" },
				);
				return [key, sibling];
			}),
	);
}
