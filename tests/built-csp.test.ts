import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { globby } from "globby";
import {
	type DefaultTreeAdapterTypes,
	defaultTreeAdapter,
	parse,
} from "parse5";
import { beforeAll, it } from "vitest";
import { parseVercelEnv } from "../src/lib/build-env.ts";
import {
	type Directives,
	parseDirectives,
	siteHeaderPolicy,
	VERCEL_TOOLBAR_SOURCES,
} from "../src/lib/csp-policy.ts";
import { config as vercelConfig } from "../vercel.ts";
import { DIST, NOTEBOOK_RENDERS, readBuiltPages } from "./built/pages.mjs";

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;

const WHITESPACE = /\s+/u;
const SCHEME_SOURCE = /^[a-z][a-z\d+.-]*:$/iu;
// The origin 'self' resolves to in production, and the base for relative URLs.
const SITE_ORIGIN = "https://www.jsolly.com";
const SCRIPT_TYPES = ["module", "text/javascript", "application/javascript"];
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
// BlogLayout's per-page directives (plan §1.13, J6): legacy post images and
// the YouTube, diagrams.net embeds and same-origin notebook frames, on dist/blog/** only.
// Page paths relative to dist/.
const BLOG_PAGES = "blog/";
const BLOG_IMG_SRC = ["'self'", "data:"];
const BLOG_FRAME_SRC = [
	"'self'",
	"https://www.youtube-nocookie.com",
	"https://viewer.diagrams.net",
];
// Vercel builds Preview deployments with VERCEL_ENV=preview, whose meta also
// allows the Vercel Toolbar on every page (src/lib/csp-policy.ts). The suite
// runs at the end of the build it checks, under the same environment.
const PREVIEW = parseVercelEnv(process.env.VERCEL_ENV) === "preview";

interface InlineScript {
	/** The HTML `type` attribute; `undefined` for SVG scripts, which have none. */
	readonly type: string | undefined;
	readonly text: string;
	readonly followsPolicy: boolean;
}

interface PageFacts {
	readonly file: string;
	readonly policy: string | undefined;
	readonly scripts: readonly InlineScript[];
	readonly scriptCount: number;
	readonly images: readonly string[];
}

const byCodeUnit = (first: string, second: string) =>
	first < second ? -1 : first > second ? 1 : 0;

function expectedSources(
	base: readonly string[],
	directive: "img-src" | "frame-src",
): string[] | null {
	const sources = PREVIEW
		? [...base, ...VERCEL_TOOLBAR_SOURCES[directive]]
		: base;
	return sources.length ? [...new Set(sources)].toSorted(byCodeUnit) : null;
}

// Walk the parsed document tree, not template.content, just as document-level
// DOM selectors do. parse5 has already repaired malformed HTML and head order.
function* elements(node: Node): Generator<Element> {
	if (!("childNodes" in node)) return;
	for (const child of node.childNodes) {
		if (defaultTreeAdapter.isElementNode(child)) yield child;
		yield* elements(child);
	}
}

function attribute(node: Element, name: string): string | null {
	return (
		node.attrs.find((attr) => attr.name === name && !attr.prefix)?.value ?? null
	);
}

function textContent(node: Node): string {
	if (defaultTreeAdapter.isTextNode(node)) return node.value;
	return "childNodes" in node ? node.childNodes.map(textContent).join("") : "";
}

/** The page's policy, which must sit in its head: a page without one fails here. */
function requirePolicy({ file, policy }: PageFacts): Directives {
	if (policy === undefined) throw new Error(`${file}: no policy in the head`);
	return parseDirectives(policy);
}

// Fetch directives fall back to default-src; no list at all means unrestricted.
function imageSources(directives: Directives): readonly string[] | undefined {
	return directives.get("img-src") ?? directives.get("default-src");
}

// Supports 'self', *, scheme sources and bare scheme+host sources; any other
// source form never matches, so an unsupported policy fails closed.
function allowsUrl(sources: readonly string[] | undefined, url: URL): boolean {
	if (!sources) return true;
	return sources.some((source) => {
		if (source === "'self'") return url.origin === SITE_ORIGIN;
		if (source === "*") return ["http:", "https:"].includes(url.protocol);
		if (SCHEME_SOURCE.test(source)) {
			return url.protocol === source.toLowerCase();
		}
		if (!URL.canParse(source)) return false;
		const host = new URL(source);
		return host.pathname === "/" && host.origin === url.origin;
	});
}

function pageFacts({ file, html }: { file: string; html: string }): PageFacts {
	// JSDOM uses this same pinned HTML parser with scripting disabled. Reading
	// its tree directly avoids building windows, CSSOM and live DOM wrappers.
	const document = parse(html, { scriptingEnabled: false });
	const nodes = [...elements(document)];
	const head = nodes.find(({ tagName }) => tagName === "head");
	const meta = head
		? [...elements(head)].find(
				(node) =>
					node.tagName === "meta" &&
					attribute(node, "http-equiv")?.toLowerCase() ===
						"content-security-policy",
			)
		: undefined;
	const policyIndex = meta ? nodes.indexOf(meta) : -1;
	const scripts: InlineScript[] = [];
	const urls: string[] = [];
	let scriptCount = 0;
	for (const [index, node] of nodes.entries()) {
		if (node.tagName === "script") {
			scriptCount++;
			if (attribute(node, "src") === null) {
				scripts.push({
					type:
						node.namespaceURI === HTML_NAMESPACE
							? (attribute(node, "type") ?? "")
							: undefined,
					text: textContent(node),
					followsPolicy: policyIndex !== -1 && index > policyIndex,
				});
			}
		}
		if (node.tagName !== "img" && node.tagName !== "source") continue;
		const src = attribute(node, "src");
		const srcset = attribute(node, "srcset");
		if (srcset === null && (node.tagName === "source" || src === null))
			continue;
		if (src) urls.push(src);
		for (const candidate of (srcset ?? "").split(",")) {
			const [candidateUrl] = candidate.trim().split(WHITESPACE);
			if (candidateUrl) urls.push(candidateUrl);
		}
	}
	return {
		file,
		policy: (meta && attribute(meta, "content")) ?? undefined,
		scripts,
		scriptCount,
		images: urls,
	};
}

// These three checks inspect the same immutable build. Parse each page once,
// retaining parsed values rather than sharing live documents across tests.
// Each build invocation (including isolated maintenance/CMS builds) reads its
// own dist; nothing is cached across builds or test processes.
let pages: readonly PageFacts[] = [];
beforeAll(async () => {
	pages = (await readBuiltPages()).map(pageFacts);
});

it("final built pages authorize Astro bootstrap through hashes and retain CSP", () => {
	assert.ok(pages.length > 0, "built HTML is required");
	for (const page of pages) {
		const { file, scripts } = page;
		const directives = requirePolicy(page);
		assert.ok(
			directives.get("default-src")?.includes("'self'"),
			`${file}: default resource restriction`,
		);
		const scriptSources = directives.get("script-src") ?? [];
		assert.ok(scriptSources.length > 0, `${file}: script policy exists`);
		assert.ok(
			!scriptSources.includes("'unsafe-inline'") &&
				!scriptSources.includes("'unsafe-eval'"),
			`${file}: arbitrary code stays blocked`,
		);
		for (const script of scripts) {
			if (script.type && !SCRIPT_TYPES.includes(script.type)) continue;
			if (!script.text) continue;
			const hash = createHash("sha256").update(script.text).digest("base64");
			assert.ok(
				scriptSources.includes(`'sha256-${hash}'`),
				`${file}: final script bytes are authorized after HTML processing`,
			);
			assert.ok(script.followsPolicy, `${file}: policy precedes scripts`);
		}
	}
});

it("every built page image loads under both the header and the page meta policy", () => {
	const headerImages = imageSources(
		parseDirectives(siteHeaderPolicy(vercelConfig)),
	);
	assert.ok(pages.length > 0, "built HTML is required");
	for (const page of pages) {
		const metaImages = imageSources(requirePolicy(page));
		for (const href of page.images) {
			const url = new URL(href, `${SITE_ORIGIN}/`);
			const shown = url.href.slice(0, 80);
			assert.ok(
				allowsUrl(headerImages, url),
				`${page.file}: ${shown} needs a vercel.ts header img-src source`,
			);
			assert.ok(
				allowsUrl(metaImages, url),
				`${page.file}: ${shown} needs a per-page img-src; the Astro meta falls back to default-src 'self'`,
			);
		}
	}
});

it("blog pages retain same-origin images and allow only the configured embed hosts in their meta policy", () => {
	const blogPages = pages.filter(({ file }) => file.startsWith(BLOG_PAGES));
	assert.ok(blogPages.length > 0, "built blog pages are required");
	for (const page of pages) {
		const directives = requirePolicy(page);
		const blog = page.file.startsWith(BLOG_PAGES);
		const self = PREVIEW ? ["'self'"] : [];
		assert.deepEqual(
			{
				"img-src": directives.get("img-src")?.toSorted(byCodeUnit) ?? null,
				"frame-src": directives.get("frame-src")?.toSorted(byCodeUnit) ?? null,
			},
			{
				"img-src": expectedSources(blog ? BLOG_IMG_SRC : self, "img-src"),
				"frame-src": expectedSources(blog ? BLOG_FRAME_SRC : self, "frame-src"),
			},
			`${page.file}: the meta widens img-src and frame-src on blog pages only`,
		);
	}
});

it("static notebook renders ship no scripts and restrict themselves to their own images", async () => {
	const files = await globby(NOTEBOOK_RENDERS, { cwd: DIST });
	assert.ok(files.length > 0, "built notebook renders are required");
	for (const file of files) {
		// biome-ignore lint/performance/noAwaitInLoops: bounded build pages are read sequentially.
		const html = await readFile(join(DIST, file), "utf8");
		const facts = pageFacts({ file, html });
		assert.equal(
			facts.scriptCount,
			0,
			`${file}: a notebook render runs no scripts`,
		);
		const directives = requirePolicy(facts);
		assert.deepEqual(directives.get("script-src"), ["'none'"], file);
		assert.deepEqual(directives.get("img-src"), ["'self'", "data:"], file);
		assert.deepEqual(
			directives.get("style-src"),
			["'self'", "'unsafe-inline'"],
			file,
		);
	}
});
