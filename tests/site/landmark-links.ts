import type { Page } from "playwright";

/** The text, href, target and rel of each link in the page's navigation landmark labelled `name`. */
export function landmarkLinks(page: Page, name: string) {
	return page.locator(`nav[aria-label="${name}"] a`).evaluateAll((links) =>
		links.map((link) => ({
			text: link.textContent.trim(),
			href: link.getAttribute("href"),
			target: link.getAttribute("target"),
			rel: link.getAttribute("rel"),
		})),
	);
}
