// Static Markdown assertions need HTML facts, not a browsing context.
// parse5 preserves HTML recovery and noscript parsing without allocating a window.
import { isRecord } from "../../src/lib/guards.ts";
import {
	attribute,
	elementsUnder,
	foldedAttribute,
	type HtmlElement,
	isHtmlElement,
	parentElement,
	parseHtml,
	textOf,
} from "../html-tree.helpers.ts";

const SPACE = /[\t\n\f\r ]+/u;
const RUNS_OF_SPACE = /\s+/gu;
const HEADINGS: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4"]);
const IMAGES: ReadonlySet<string> = new Set(["img"]);
// Every HTML heading level, deliberately independent of HEADINGS above: the
// outline must fail on a stray h5 or h6 even if the id levels ever narrow.
const OUTLINE_HEADINGS: ReadonlySet<string> = new Set([
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
]);

/** What the static suites read from one built page. */
export interface MarkdownHtmlFacts {
	/** Every JSON-LD block, parsed. */
	readonly structured: readonly unknown[];
	/** The text of <main> with runs of whitespace collapsed, or null without one. */
	readonly main: string | null;
	/** The manifest link's href: undefined without a link, null for a link without one. */
	readonly manifest: string | null | undefined;
	readonly blogPostings: number;
	/** The ids of the h1-h4 headings inside the article body. */
	readonly headingIds: readonly string[];
	/** The src of every image inside the article body. */
	readonly articleImages: readonly string[];
	readonly openLinks: readonly (string | null)[];
	readonly related: string | null;
	readonly alternate: string | null;
	readonly image: string | null;
	readonly imageAlt: string | null;
	/** The first h1's trimmed text, or "" without one. */
	readonly title: string;
	/** The tag of the outline's opening heading, or null without headings. */
	readonly firstHeading: string | null;
	/** The tag of the first heading that is or sits inside the Context7 note. */
	readonly noteHeading: string | null;
	readonly bodyText: string;
	readonly note: {
		readonly hidden: string | null;
		readonly screenReaderOnly: boolean;
		readonly firstInBody: boolean;
	};
}

const hasClass = (element: HtmlElement, name: string): boolean =>
	attribute(element, "class")?.split(SPACE).includes(name) ?? false;

const attributeOf = (
	element: HtmlElement | undefined,
	name: string,
): string | null => (element ? attribute(element, name) : null);

/** Whether `element` or one of its ancestors satisfies `test`. */
function atOrUnder(
	element: HtmlElement,
	test: (candidate: HtmlElement) => boolean,
): boolean {
	for (
		let current: HtmlElement | null = element;
		current !== null;
		current = parentElement(current)
	) {
		if (test(current)) return true;
	}
	return false;
}

export function markdownHtmlFacts(html: string): MarkdownHtmlFacts {
	const elements = [...elementsUnder(parseHtml(html))];
	const find = (test: (element: HtmlElement) => boolean) => elements.find(test);
	const meta = (property: string) =>
		find(
			(element) =>
				element.tagName === "meta" &&
				attribute(element, "property") === property,
		);
	const link = (rel: string, type: string) =>
		find(
			(element) =>
				element.tagName === "link" &&
				foldedAttribute(element, "rel") === rel &&
				foldedAttribute(element, "type") === type,
		);
	// Strictly inside: the article-body element itself is not in the article.
	const inArticle = (element: HtmlElement) => {
		const parent = parentElement(element);
		return (
			parent !== null &&
			atOrUnder(parent, (ancestor) => hasClass(ancestor, "article-body"))
		);
	};
	const inArticleValues = (tags: ReadonlySet<string>, name: string) =>
		elements.flatMap((element) => {
			const value = attribute(element, name);
			return tags.has(element.tagName) && value !== null && inArticle(element)
				? [value]
				: [];
		});
	const body = find(
		(element) => element.tagName === "body" && isHtmlElement(element),
	);
	const note = find(
		(element) => attribute(element, "data-context7-ask") !== null,
	);
	// Counts the note itself, unlike inArticle above: a note element that is a
	// heading takes the first-heading slot exactly like a heading in its label.
	const atOrInNote = (element: HtmlElement) =>
		atOrUnder(element, (ancestor) => ancestor === note);
	const structured: readonly unknown[] = elements
		.filter(
			(element) =>
				element.tagName === "script" &&
				foldedAttribute(element, "type") === "application/ld+json",
		)
		.map((element): unknown => JSON.parse(textOf(element)));
	const main = find((element) => element.tagName === "main");
	const manifest = find(
		(element) =>
			element.tagName === "link" &&
			foldedAttribute(element, "rel") === "manifest",
	);
	const h1 = find((element) => element.tagName === "h1");
	return {
		structured,
		main: main ? textOf(main).replace(RUNS_OF_SPACE, " ").trim() : null,
		manifest: manifest ? attribute(manifest, "href") : undefined,
		blogPostings: structured.filter(
			(entry) => isRecord(entry) && entry["@type"] === "BlogPosting",
		).length,
		headingIds: inArticleValues(HEADINGS, "id"),
		articleImages: inArticleValues(IMAGES, "src"),
		openLinks: elements
			.filter(
				(element) =>
					element.tagName === "a" && hasClass(element, "open-button"),
			)
			.map((element) => attribute(element, "href")),
		related: attributeOf(link("related", "application/json"), "href"),
		alternate: attributeOf(link("alternate", "text/markdown"), "href"),
		image: attributeOf(meta("og:image"), "content"),
		imageAlt: attributeOf(meta("og:image:alt"), "content"),
		title: h1 ? textOf(h1).trim() : "",
		// `elements` is document order, so this is the outline's opening level.
		firstHeading:
			find((element) => OUTLINE_HEADINGS.has(element.tagName))?.tagName ?? null,
		// The note opens the body, so a heading it contains or is would take that
		// slot even at h1, where firstHeading alone still reads "h1".
		noteHeading:
			find(
				(element) =>
					OUTLINE_HEADINGS.has(element.tagName) && atOrInNote(element),
			)?.tagName ?? null,
		bodyText: body ? textOf(body) : "",
		note: {
			hidden: attributeOf(note, "aria-hidden"),
			screenReaderOnly: note !== undefined && hasClass(note, "sr-only"),
			firstInBody:
				note !== undefined &&
				body?.childNodes.find((child) => "tagName" in child) === note,
		},
	};
}
