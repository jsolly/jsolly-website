import type { DefaultTreeAdapterTypes } from "parse5";
import { defaultTreeAdapter, parse } from "parse5";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** A replacement of `html.slice(start, end)`. */
interface Edit {
	readonly start: number;
	readonly end: number;
	readonly value: string;
}

/**
 * Pins every same-origin `/_astro/*.css` stylesheet link in `html` to
 * `deploymentId`. Astro pins JS entrypoints and imports itself but omits
 * static CSS links. Only those `href` attributes change; every other byte,
 * inline scripts and island hydration comments included, is kept.
 */
export function pinStylesheets(html: string, deploymentId: string): string {
	const document = parse(html, {
		sourceCodeLocationInfo: true,
		scriptingEnabled: false,
	});
	return [...elements(document)]
		.flatMap((element) => stylesheetHrefEdit(element, deploymentId) ?? [])
		.toSorted((a, b) => b.start - a.start)
		.reduce(
			(pinned, { start, end, value }) =>
				pinned.slice(0, start) + value + pinned.slice(end),
			html,
		);
}

function* elements(node: Node): Generator<Element> {
	if (defaultTreeAdapter.isElementNode(node)) yield node;
	if ("childNodes" in node) {
		for (const child of node.childNodes) yield* elements(child);
	}
}

function stylesheetHrefEdit(
	element: Element,
	deploymentId: string,
): Edit | undefined {
	if (element.tagName !== "link") return;
	const attribute = (name: string) =>
		element.attrs.find((candidate) => candidate.name === name)?.value;
	const href = attribute("href");
	if (
		attribute("rel")?.toLowerCase() !== "stylesheet" ||
		!href?.startsWith("/_astro/")
	) {
		return;
	}
	const url = new URL(href, "https://build.invalid");
	if (!url.pathname.endsWith(".css")) return;
	url.searchParams.set("dpl", deploymentId);
	const { href: location } = element.sourceCodeLocation?.attrs ?? {};
	if (!location) {
		throw new Error(`parse5 reported no source location for href="${href}".`);
	}
	return {
		start: location.startOffset,
		end: location.endOffset,
		// nosemgrep: javascript.audit.detect-replaceall-sanitization.detect-replaceall-sanitization -- Build-time URLSearchParams already percent-encodes attribute-sensitive characters; ampersand separators alone need HTML encoding.
		value: `href="${url.pathname}${url.search.replaceAll("&", "&amp;")}"`,
	};
}
