// Server-rendered native browsing: transforms the build's own collection page
// into one filtered, paginated result page, keeping its cards, head and CSP.
import {
	type DefaultTreeAdapterMap,
	html as htmlSpec,
	parse,
	parseFragment,
	serialize,
	defaultTreeAdapter as tree,
} from "parse5";
import { COLLECTION_PATHS } from "./constants.ts";
import {
	type BrowseRequest,
	browseFormValues,
	paginateBrowseRecipes,
} from "./recipe-browse.ts";
import { recipeBrowseHref } from "./recipe-url.ts";
import type { BrowseRecipe, RecipeType } from "./types.ts";

type Node = DefaultTreeAdapterMap["node"];
type ParentNode = DefaultTreeAdapterMap["parentNode"];
type ChildNode = DefaultTreeAdapterMap["childNode"];
type Element = DefaultTreeAdapterMap["element"];

const SPACE_RE = /\s+/u;
const PARSE = { scriptingEnabled: false } as const;

const attr = (node: Element, name: string) =>
	node.attrs.find((item) => item.name === name)?.value;
const hasClass = (node: Element, name: string) =>
	(attr(node, "class") ?? "").split(SPACE_RE).includes(name);
const hasAnyClass = (node: Element, ...names: readonly string[]) =>
	names.some((name) => hasClass(node, name));

/** The node itself, when it is an element, and every element below it. */
function elements(node: Node): Element[] {
	const below = "childNodes" in node ? node.childNodes.flatMap(elements) : [];
	return tree.isElementNode(node) ? [node, ...below] : below;
}

function find(
	root: Node,
	matches: (node: Element) => boolean,
	missing: string,
): Element {
	const found = elements(root).find(matches);
	if (!found) throw new Error(`Recipe browse template is missing ${missing}.`);
	return found;
}

function parentOf(node: ChildNode): ParentNode {
	if (!node.parentNode)
		throw new Error("Recipe browse template has a detached element.");
	return node.parentNode;
}

function setAttr(node: Element, name: string, value: string | null): void {
	node.attrs = node.attrs.filter((item) => item.name !== name);
	if (value !== null) node.attrs.push({ name, value });
}

function replaceChildren(node: ParentNode, children: ChildNode[]): void {
	node.childNodes = children;
	for (const child of children) child.parentNode = node;
}

/** Replace `node` in its parent with `replacement` (nothing removes it). */
function replaceWith(node: Element, replacement: ChildNode[]): void {
	const parent = parentOf(node);
	replaceChildren(
		parent,
		parent.childNodes.flatMap((child) =>
			child === node ? replacement : [child],
		),
	);
}

function setText(node: Element, value: string): void {
	replaceChildren(node, []);
	tree.insertText(node, value);
}

/** Transform only the native library, keeping the build's own cards, head and CSP. */
export function renderBrowseHTML(
	html: string,
	recipes: readonly BrowseRecipe[],
	collection: RecipeType,
	state: BrowseRequest,
	fragments: Readonly<Record<string, string>>,
): string {
	const document = parse(html, PARSE);
	const robots = elements(document).filter(
		(node) => node.tagName === "meta" && attr(node, "name") === "robots",
	);
	const library = find(
		document,
		(node) => hasClass(node, "meal-library"),
		"its library",
	);
	const island = parentOf(library);
	const form = find(
		library,
		(node) => attr(node, "id") === "recipe-browse-form",
		"its native form",
	);
	const grid = find(
		library,
		(node) => hasClass(node, "recipe-grid"),
		"its card grid",
	);
	if (!tree.isElementNode(island) || island.tagName !== "astro-island")
		throw new Error("Recipe browse template is missing its library island.");
	// These requests explicitly use native browsing. Do not hydrate the old
	// canonical island over the filtered results or restore unrelated saved filters.
	island.tagName = "div";
	island.nodeName = "div";
	island.attrs = [{ name: "class", value: "recipe-server-browse" }];
	setAttr(library, "aria-busy", "false");
	setAttr(library, "data-preferences-ready", "true");
	setAttr(library, "data-server-browse", "true");
	for (const node of elements(library))
		if (node.tagName === "noscript") replaceWith(node, node.childNodes);
	const controls = find(
		library,
		(node) => hasClass(node, "library-controls"),
		"its collection navigation",
	);
	replaceChildren(
		controls,
		controls.childNodes.filter(
			(node) =>
				tree.isElementNode(node) && hasClass(node, "collection-options"),
		),
	);
	for (const node of elements(library))
		if (hasAnyClass(node, "enhanced-shuffle", "recipe-print-action"))
			replaceWith(node, []);
	const values = browseFormValues(state);
	for (const node of elements(form)) {
		const name = attr(node, "name");
		if (name === undefined || !Object.hasOwn(values, name)) continue;
		const selected = values[name] ?? [];
		if (node.tagName === "select") {
			const options = elements(node).filter(
				(child) => child.tagName === "option",
			);
			for (const option of options) {
				const value = attr(option, "value");
				setAttr(
					option,
					"selected",
					value !== undefined && selected.includes(value) ? "" : null,
				);
			}
		} else if (node.tagName === "input") {
			const type = attr(node, "type");
			if (type === "checkbox" || type === "radio")
				setAttr(
					node,
					"checked",
					selected.includes(attr(node, "value") || "on") ? "" : null,
				);
			else setAttr(node, "value", selected[0] ?? "");
		}
	}
	const result = paginateBrowseRecipes(recipes, collection, state);
	const cards = result.recipes.map((recipe) => {
		const fragment = fragments[recipe.id];
		const card =
			fragment === undefined
				? undefined
				: parseFragment(fragment, PARSE).childNodes.find(
						(node): node is Element =>
							tree.isElementNode(node) && hasClass(node, "recipe-card"),
					);
		if (!card)
			throw new Error(`Recipe browse template is missing card ${recipe.id}.`);
		for (const node of elements(card)) {
			if (node.tagName === "noscript") replaceWith(node, node.childNodes);
			else if (hasClass(node, "deferred-card-image")) replaceWith(node, []);
		}
		for (const link of elements(card))
			if (
				link.tagName === "a" &&
				attr(link, "href")?.startsWith(`/recipes/${recipe.id}/`)
			)
				setAttr(link, "href", recipeBrowseHref(recipe, state.settings));
		return card;
	});
	replaceChildren(grid, cards);
	const results = find(
		library,
		(node) => attr(node, "id") === "meal-results",
		"its results",
	);
	setAttr(results, "data-match-count", String(result.total));
	setAttr(results, "data-page", String(result.page));
	setText(
		find(library, (node) => hasClass(node, "no-results"), "its result status"),
		result.total
			? `${result.total} ${result.total === 1 ? "recipe" : "recipes"} found`
			: "No recipes match your search and filters. Try fewer words or adjust the filters.",
	);
	for (const node of elements(library))
		if (hasAnyClass(node, "recipe-pagination", "load-more"))
			replaceWith(node, []);
	const action = attr(form, "action") || COLLECTION_PATHS[collection];
	const pageHref = (page: number) => {
		const params = new URLSearchParams();
		for (const [name, selected] of Object.entries(values))
			for (const value of selected) params.append(name, value);
		params.set("page", String(page));
		return `${action}?${params}`;
	};
	const pagination = tree.createElement("nav", htmlSpec.NS.HTML, [
		{ name: "class", value: "recipe-pagination" },
		{ name: "aria-label", value: "Recipe pages" },
	]);
	const pages: readonly (readonly [number | null, string])[] = [
		[result.page > 1 ? result.page - 1 : null, "Previous recipes"],
		[result.nextPage, "Next recipes"],
	];
	for (const [page, label] of pages) {
		if (page === null) continue;
		const link = tree.createElement("a", htmlSpec.NS.HTML, [
			{ name: "href", value: pageHref(page) },
		]);
		tree.insertText(link, label);
		tree.appendChild(pagination, link);
	}
	tree.appendChild(parentOf(grid), pagination);
	// Filters are discovery variants, never separate search-index pages.
	for (const meta of robots) setAttr(meta, "content", "noindex, follow");
	return serialize(document, PARSE);
}
