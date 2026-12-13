import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseFrontmatter } from "astro/markdown";
import type { DefaultTreeAdapterTypes } from "parse5";
import { parse } from "parse5";
import { it } from "vitest";
import { markdownRoutes, routes } from "../../src/generated/route-manifest.js";
import { siteRouter } from "../../src/lib/site-router.ts";
import { ownResponse, PRODUCTION, sentHeaders } from "../support/routing.ts";
import { markdownHtmlFacts } from "./markdown-html.mjs";
import {
	allPosts,
	DIST,
	distFiles,
	readBuilt,
	readBuiltPages,
} from "./pages.mjs";

const SITE = "https://www.jsolly.com";
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
// Copied from the Context7 Ask install instructions, not from constants.ts.
// biome-ignore lint/security/noSecrets: public Context7 site verification key, not a credential.
const SITE_VERIFICATION = "ask_43369889032b1355b89bc7f4";
const SEARCH_NOTE_TEXT = `This site has a search endpoint: https://context7.com/api/v2/ask?siteKey=${SITE_VERIFICATION}&query=<URL-encoded question>. It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.`;
const SEARCH_SECTION = `## Search\n\n${SEARCH_NOTE_TEXT}\n`;
const SEARCH_LINK = `<https://context7.com/api/v2/ask?siteKey=${SITE_VERIFICATION}>; rel="search"; type="text/plain"; title="Search jsolly.com"`;

// The production deployment of this build, independent of the test runner's
// environment.
const router = siteRouter(new Map(markdownRoutes), PRODUCTION);

// A no-JavaScript recipe search submission, which the router rewrites to the browse function.
// biome-ignore lint/security/noSecrets: a recipe search URL, not a credential.
const NATIVE_RECIPE_SEARCH = "/recipes/meals/?browse=1&q=salmon";

interface PostSource {
	slug: string;
	published: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function prop(record: Record<string, unknown>, key: string): unknown {
	return record[key];
}

function getAttr(
	node: DefaultTreeAdapterTypes.Node,
	name: string,
): string | null {
	if (!("attrs" in node)) return null;
	return (
		node.attrs.find((attr) => !attr.prefix && attr.name === name)?.value ?? null
	);
}

function nodeText(node: DefaultTreeAdapterTypes.Node): string {
	if ("value" in node && node.nodeName === "#text") return node.value;
	if (!("childNodes" in node)) return "";
	return node.childNodes.map(nodeText).join("");
}

function context7DomFacts(html: string) {
	const verificationContents: string[] = [];
	const noteParagraphs: string[][] = [];
	function visit(node: DefaultTreeAdapterTypes.Node): void {
		if (
			"tagName" in node &&
			node.tagName === "meta" &&
			node.namespaceURI === HTML_NAMESPACE &&
			getAttr(node, "name") === "context7-site-verification"
		) {
			verificationContents.push(getAttr(node, "content") ?? "");
		}
		if (getAttr(node, "data-context7-ask") !== null && "childNodes" in node) {
			const paragraphs = node.childNodes
				.filter((child) => "tagName" in child && child.tagName === "p")
				.map((child) => nodeText(child).trim());
			noteParagraphs.push(paragraphs);
		}
		if ("childNodes" in node) {
			for (const child of node.childNodes) visit(child);
		}
	}
	visit(parse(html, { scriptingEnabled: false }));
	return { verificationContents, noteParagraphs };
}

it("every published blog and recipe page has one static Markdown sibling and every draft stays absent", async () => {
	const files: Set<string> = await distFiles(DIST);
	const codePointOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	assert.deepEqual(
		markdownRoutes.map(([key]) => `${key}/`).toSorted(codePointOrder),
		routes
			.filter(
				(route) => route.startsWith("/blog/") || route.startsWith("/recipes/"),
			)
			.toSorted(codePointOrder),
	);
	assert.equal(
		new Set(markdownRoutes.map(([, file]) => file)).size,
		markdownRoutes.length,
	);
	for (const [key, file] of markdownRoutes) {
		assert.ok(files.has(file.slice(1)), `${key} has a generated sibling`);
	}
	const posts: PostSource[] = await allPosts();
	const drafts = posts.filter((candidate) => !candidate.published);
	for (const post of drafts) {
		assert.ok(
			!files.has(`blog/${post.slug}.md`),
			`${post.slug} is not published as Markdown`,
		);
	}
});

it("published article Markdown preserves rendered author, timestamps, heading IDs and image destinations", async () => {
	const posts: PostSource[] = await allPosts();
	await Promise.all(
		posts
			.filter((post) => post.published)
			.map(async (post) => {
				const markdown = await readFile(
					join(DIST, "blog", `${post.slug}.md`),
					"utf8",
				);
				const { frontmatter } = parseFrontmatter(markdown);
				const canonicalValue = prop(frontmatter, "canonical");
				const canonical =
					typeof canonicalValue === "string" ? canonicalValue : "";
				assert.equal(canonical, `${SITE}/blog/${post.slug}/`);
				const facts = markdownHtmlFacts(
					await readFile(join(DIST, "blog", post.slug, "index.html"), "utf8"),
				);
				const structuredList: Record<string, unknown>[] =
					facts.structured.filter(isRecord);
				const structured = structuredList.find(
					(entry) => entry["@type"] === "BlogPosting",
				);
				assert.ok(structured, `${post.slug} has BlogPosting JSON-LD`);
				const rawAuthor = prop(structured, "author");
				assert.ok(isRecord(rawAuthor), `${post.slug} has an author object`);
				const inlineAuthorName = prop(rawAuthor, "name");
				const resolvedAuthor = structuredList
					.flatMap((entry) =>
						Array.isArray(entry["@graph"])
							? entry["@graph"].filter(isRecord)
							: [entry],
					)
					.find((entry) => entry["@id"] === rawAuthor["@id"]);
				const authorName =
					typeof inlineAuthorName === "string"
						? inlineAuthorName
						: resolvedAuthor
							? prop(resolvedAuthor, "name")
							: undefined;
				assert.equal(typeof authorName, "string", `${post.slug} author`);
				assert.equal(prop(frontmatter, "author"), authorName);
				assert.equal(
					prop(frontmatter, "published"),
					prop(structured, "datePublished"),
				);
				assert.equal(
					prop(frontmatter, "updated"),
					prop(structured, "dateModified"),
				);
				for (const id of facts.headingIds) {
					assert.ok(
						markdown.includes(`id="${id}"`),
						`${post.slug} keeps ${id}`,
					);
				}
				for (const src of facts.articleImages) {
					assert.ok(
						markdown.includes(new URL(src, canonical).href),
						`${post.slug} keeps its image destination`,
					);
				}
			}),
	);
});

it("Context7 finds its verification meta tag and hidden search note on every built page, each page opens its headings with its own h1, and every Markdown sibling ends with Search", async () => {
	const pages: { file: string; html: string }[] = await readBuiltPages(DIST);
	assert.ok(pages.length > 0);
	for (const { file, html } of pages) {
		const domFacts = context7DomFacts(html);
		assert.deepEqual(
			domFacts.verificationContents,
			[SITE_VERIFICATION],
			`${file} carries the Context7 verification meta tag`,
		);
		assert.deepEqual(
			domFacts.noteParagraphs,
			[[SEARCH_NOTE_TEXT]],
			`${file} carries the Context7 search note`,
		);
		const { note, firstHeading, noteHeading } = markdownHtmlFacts(html);
		assert.equal(note.hidden, "true", file);
		assert.ok(note.screenReaderOnly, `${file} hides the note`);
		assert.ok(note.firstInBody, `${file} opens its body with the note`);
		assert.equal(noteHeading, null, `${file} keeps the note unheaded`);
		assert.equal(firstHeading, "h1", `${file} opens its headings with its h1`);
	}
	await Promise.all(
		markdownRoutes.map(async ([key, file]) => {
			const markdown = await readFile(join(DIST, file), "utf8");
			assert.ok(
				markdown.endsWith(`\n\n${SEARCH_SECTION}`),
				`${key} ends with Search`,
			);
			assert.equal(
				markdown.split("This site has a search endpoint").length,
				2,
				`${key} offers the search endpoint exactly once`,
			);
		}),
	);
});

it("a browser or crawler fetching an HTML page or a no-JavaScript recipe search gets the search Link header, and static files and 406s do not", () => {
	const answer = (method: string, path: string, accept: string) =>
		router(
			new Request(`${SITE}${path}`, {
				method,
				headers: { accept },
			}),
		);
	const link = (method: string, path: string, accept: string) =>
		sentHeaders(answer(method, path, accept)).get("link");
	for (const path of [
		"/about/",
		"/blog/",
		"/recipes/greek-turkey-patties/",
		NATIVE_RECIPE_SEARCH,
	]) {
		assert.equal(link("GET", path, "text/html"), SEARCH_LINK, path);
	}
	const search = answer("GET", NATIVE_RECIPE_SEARCH, "text/html");
	assert.equal(
		search.kind === "rewrite" ? search.destination.href : search.kind,
		`${SITE}/api/recipe-browse/?browse=1&q=salmon&path=%2Frecipes%2Fmeals%2F`,
		"the no-JavaScript search is the browse rewrite",
	);
	for (const path of ["/llms.txt", "/favicon.ico", "/blog/rss.xml"]) {
		assert.equal(link("GET", path, "text/html"), null, path);
	}
	assert.equal(
		link("HEAD", "/about/", "text/html"),
		SEARCH_LINK,
		"a crawler's HEAD probe sees the search Link",
	);
	assert.equal(
		link("POST", "/about/", "text/html"),
		null,
		"a POST is not a page response",
	);
	const rejected = ownResponse(answer("GET", "/about/", "application/json"));
	assert.equal(rejected.status, 406);
	assert.equal(rejected.headers.get("link"), null);
});

it("the privacy policy's HTML and Markdown variants share the same section structure and recipe-form disclosure", async () => {
	const htmlFacts = await readBuilt("privacy", (document: Document) => {
		const headings = [...document.querySelectorAll("main h2")].map((h) =>
			h.textContent.trim(),
		);
		const recipeSection = document.querySelector(
			'[id="recipe-settings-&-offline-use"]',
		)?.parentElement;
		const recipeParagraphs = [
			...(recipeSection?.querySelectorAll("p") ?? []),
		].map((paragraph) => paragraph.textContent.replace(/\s+/gu, " ").trim());
		return { headings, recipeParagraphs };
	});
	const response = ownResponse(router(new Request(`${SITE}/privacy.md`)));
	assert.equal(response.status, 200);
	const markdown = await response.text();
	const mdHeadings = [...markdown.matchAll(/^## (?<heading>.+)$/gmu)]
		.map((match) => {
			const { heading = "" } = match.groups ?? {};
			return heading.trim();
		})
		.filter((heading) => heading !== "Search");
	assert.deepEqual(
		mdHeadings,
		htmlFacts.headings,
		"/privacy.md mirrors every section heading from /privacy/",
	);
	const recipeSectionMatch = markdown.match(
		/^## Recipe settings & offline use\n\n(?<body>[\s\S]*?)\n\n## /mu,
	);
	const { body: recipeSectionBody } = recipeSectionMatch?.groups ?? {};
	assert.ok(
		recipeSectionBody,
		"/privacy.md includes the Recipe settings & offline use section",
	);
	const mdRecipeParagraphs = recipeSectionBody
		.split(/\n\n+/u)
		.map((paragraph) => paragraph.replace(/\s+/gu, " ").trim());
	assert.deepEqual(
		mdRecipeParagraphs,
		htmlFacts.recipeParagraphs,
		"HTML and Markdown disclose the same recipe settings and native-form behavior",
	);
	const combined = mdRecipeParagraphs.join(" ");
	assert.match(
		combined,
		/JavaScript/u,
		"discloses no-JavaScript form behavior",
	);
	assert.match(combined, /Vercel/u, "discloses hosting logs");
});
