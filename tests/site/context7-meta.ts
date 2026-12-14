import {
	attribute,
	elementsUnder,
	isHtmlElement,
	parseHtml,
} from "./html-tree.ts";

// biome-ignore lint/security/noSecrets: public Context7 site verification key, not a credential.
export const SITE_VERIFICATION = "ask_43369889032b1355b89bc7f4";

/** What a page carries for Context7 Ask: its verification meta tag and its hidden note. */
export interface Context7MetaFacts {
	readonly hasVerificationMeta: boolean;
	readonly hasContext7Note: boolean;
}

/** Reads the Context7 Ask verification meta tag and hidden note off the built page `html`. */
export function inspectContext7Meta(html: string): Context7MetaFacts {
	const elements = [...elementsUnder(parseHtml(html))];
	return {
		hasVerificationMeta: elements.some(
			(element) =>
				element.tagName === "meta" &&
				isHtmlElement(element) &&
				attribute(element, "name") === "context7-site-verification" &&
				attribute(element, "content") === SITE_VERIFICATION,
		),
		hasContext7Note: elements.some(
			(element) => attribute(element, "data-context7-ask") !== null,
		),
	};
}
