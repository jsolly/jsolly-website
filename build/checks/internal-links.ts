// Every same-origin link, image, script and form in a built page names a file
// the build wrote, or a portfolio page's Markdown the middleware answers, and
// every #fragment names an id on its target page.

import { JSOLLY_ORIGIN } from "../blogthedata-redirects.ts";
import { type BuiltSite, fileFor, middlewareMarkdown } from "./built-site.ts";

export function internalLinkProblems(site: BuiltSite): string[] {
	const problems: string[] = [];
	for (const [file, page] of site.pages) {
		for (const { attribute, url } of page.references) {
			if (url.origin !== JSOLLY_ORIGIN) continue;
			if (middlewareMarkdown(url.pathname)) continue;
			const target = fileFor(url.pathname);
			if (!site.files.has(target)) {
				problems.push(
					`${file}: ${attribute} ${url.pathname} names no built file`,
				);
				continue;
			}
			const fragment = decodeURIComponent(url.hash.slice(1));
			if (fragment === "") continue;
			const targetPage = site.pages.get(target);
			if (targetPage !== undefined && !targetPage.ids.has(fragment))
				problems.push(
					`${file}: ${attribute} ${url.pathname}${url.hash} names no id on its page`,
				);
		}
	}
	return problems;
}
