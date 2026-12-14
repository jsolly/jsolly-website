// One typed reading of built HTML for the static suites: parse5's tree with
// scripting disabled, the way a browser that runs no script parses a page,
// so <noscript> content is markup. No window, CSSOM or live DOM is built.
import {
	type DefaultTreeAdapterTypes,
	defaultTreeAdapter,
	parse,
} from "parse5";

type HtmlNode = DefaultTreeAdapterTypes.Node;
export type HtmlElement = DefaultTreeAdapterTypes.Element;

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";

/** `html` parsed as a document, as a browser with scripting disabled would. */
export function parseHtml(html: string): DefaultTreeAdapterTypes.Document {
	return parse(html, { scriptingEnabled: false });
}

/**
 * Every element under `node` in document order, `node` itself excluded. A
 * template's content is a separate fragment, outside document selectors, so
 * it is not walked.
 */
export function* elementsUnder(node: HtmlNode): Generator<HtmlElement> {
	if (!("childNodes" in node)) return;
	for (const child of node.childNodes) {
		if (!defaultTreeAdapter.isElementNode(child)) continue;
		yield child;
		yield* elementsUnder(child);
	}
}

/** The unprefixed attribute `name` of `element`, or null when it has none. */
export function attribute(element: HtmlElement, name: string): string | null {
	return (
		element.attrs.find((entry) => !entry.prefix && entry.name === name)
			?.value ?? null
	);
}

/** The concatenated text of every text node under `node`, as `textContent` reads it. */
export function textOf(node: HtmlNode): string {
	if (defaultTreeAdapter.isTextNode(node)) return node.value;
	return "childNodes" in node ? node.childNodes.map(textOf).join("") : "";
}

/** `element`'s parent when that parent is an element, else null. */
export function parentElement(element: HtmlElement): HtmlElement | null {
	const parent = element.parentNode;
	return parent !== null && defaultTreeAdapter.isElementNode(parent)
		? parent
		: null;
}

/** Whether `element` is in the HTML namespace rather than SVG or MathML. */
export const isHtmlElement = (element: HtmlElement): boolean =>
	element.namespaceURI === HTML_NAMESPACE;

/**
 * The unprefixed attribute `name`, lowercased on an HTML element, where
 * keyword values such as `rel` and `type` are ASCII case-insensitive; in SVG
 * or MathML they are compared as written.
 */
export function foldedAttribute(
	element: HtmlElement,
	name: string,
): string | null {
	const value = attribute(element, name);
	return value !== null && isHtmlElement(element) ? value.toLowerCase() : value;
}
