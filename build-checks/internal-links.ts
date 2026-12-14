// Every same-origin link, image, script and form in a built page names a file
// the build wrote, or a portfolio page's Markdown the middleware answers, and
// every #fragment names an id on its target page.
import { JSOLLY_ORIGIN } from "../build/blogthedata-redirects.ts";
import { markdownForPath } from "../src/content/agent-pages.ts";
import { type BuiltSite, fileFor } from "./built-site.ts";

// /about.md answers the /about page key's Markdown; /index.md answers /.
function middlewareAnswers(pathname: string): boolean {
	if (!pathname.endsWith(".md")) return false;
	const key = pathname === "/index.md" ? "/" : pathname.slice(0, -".md".length);
	return markdownForPath(key, JSOLLY_ORIGIN) !== null;
}

export function internalLinkProblems(site: BuiltSite): string[] {
	const problems: string[] = [];
	for (const [file, page] of site.pages) {
		for (const { attribute, url } of page.references) {
			if (url.origin !== JSOLLY_ORIGIN) continue;
			if (middlewareAnswers(url.pathname)) continue;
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
