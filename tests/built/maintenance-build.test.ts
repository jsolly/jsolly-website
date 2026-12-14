import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, it } from "vitest";
import { z } from "zod";
import type { Routing } from "../../src/lib/edge-routing.ts";
import { siteRouter } from "../../src/lib/site-router.ts";
import { ownResponse } from "../support/routing.ts";
import {
	attribute,
	elementsUnder,
	isHtmlElement,
	parseHtml,
} from "./html-tree.ts";
import { type MarkdownHtmlFacts, markdownHtmlFacts } from "./markdown-html.ts";
import { type BuiltPage, exists, readBuiltPages } from "./pages.ts";
import { createTempCopy, requireSuccess, type TempCopy } from "./temp-copy.ts";

// `npm run build:maintenance` (MAINTENANCE_MODE=true) takes the whole site
// offline — portfolio, blog, and recipes — while shipping no recipe service
// worker or manifest so installed recipe apps keep their offline copy.
const MAINTENANCE_HEADING = "Under Maintenance";
const POST_TEXT = "I freaking love MDN";
const BLOG_PAGE = "blog/works-cited/index.html";
const RECIPE_WORKER = "recipes/service-worker.js";
// The setup runs a whole production build (Astro, Markdown siblings, the
// recipe worker and the CSP suite) in a copy: about 45 seconds alone, and
// often past the suite's one-minute hook default beside three other workers.
const MAINTENANCE_BUILD_TIMEOUT_MS = 180_000;
// biome-ignore lint/security/noSecrets: public Context7 site verification key, not a credential.
const SITE_VERIFICATION = "ask_43369889032b1355b89bc7f4";
const SEARCH_SECTION = `## Search\n\nThis site has a search endpoint: https://context7.com/api/v2/ask?siteKey=${SITE_VERIFICATION}&query=<URL-encoded question>. It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.\n`;
const SEARCH_LINK = `<https://context7.com/api/v2/ask?siteKey=${SITE_VERIFICATION}>; rel="search"; type="text/plain"; title="Search jsolly.com"`;

// The generated module's shape, as src/generated/route-manifest.d.ts declares it.
const ROUTE_MANIFEST = z.object({
	markdownRoutes: z.array(z.tuple([z.string(), z.string()])),
});

type MaintenancePageFacts = BuiltPage &
	Pick<
		MarkdownHtmlFacts,
		| "main"
		| "manifest"
		| "blogPostings"
		| "firstHeading"
		| "noteHeading"
		| "note"
	> & {
		readonly hasVerificationMeta: boolean;
		readonly hasContext7Note: boolean;
	};

interface MaintenanceMarkdown {
	key: string;
	file: string;
	body: string;
}

function inspectContext7Meta(html: string) {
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

let copy: TempCopy | undefined;
let pages: MaintenancePageFacts[];
let workerBuilt: boolean;
let markdownPages: MaintenanceMarkdown[];
let maintenanceRouter: (request: Request) => Routing;

beforeAll(async () => {
	const activeCopy = await createTempCopy("maintenance");
	copy = activeCopy;
	requireSuccess(activeCopy.npmRun("build:maintenance"));
	const dist = join(activeCopy.dir, "dist");
	const manifestModule = ROUTE_MANIFEST.parse(
		await import(
			pathToFileURL(join(activeCopy.dir, "src/generated/route-manifest.js"))
				.href
		),
	);
	// The router a MAINTENANCE_MODE=true production deployment of this build
	// runs.
	maintenanceRouter = siteRouter(new Map(manifestModule.markdownRoutes), {
		VERCEL_ENV: "production",
		MAINTENANCE_MODE: "true",
	});
	markdownPages = await Promise.all(
		manifestModule.markdownRoutes.map(async ([key, file]) => ({
			key,
			file,
			body: await readFile(join(dist, file), "utf8"),
		})),
	);
	workerBuilt = await exists(join(dist, RECIPE_WORKER));
	pages = (await readBuiltPages(dist)).map(({ file, html }) => {
		const { main, manifest, blogPostings, firstHeading, noteHeading, note } =
			markdownHtmlFacts(html);
		const { hasVerificationMeta, hasContext7Note } = inspectContext7Meta(html);
		return {
			file,
			html,
			main,
			manifest,
			blogPostings,
			firstHeading,
			noteHeading,
			note,
			hasVerificationMeta,
			hasContext7Note,
		};
	});
}, MAINTENANCE_BUILD_TIMEOUT_MS);

afterAll(async () => {
	await copy?.remove();
});

it("maintenance hides every generated Markdown body and answers direct or negotiated GET/HEAD with 503", async () => {
	assert.equal(
		markdownPages.length,
		pages.filter(
			({ file }) => file.startsWith("blog/") || file.startsWith("recipes/"),
		).length,
		"the maintenance contract covers every generated section page",
	);
	await Promise.all(
		markdownPages.map(async ({ key, file, body }) => {
			assert.ok(
				body.startsWith("# Maintenance\n"),
				`${file} contains only maintenance Markdown`,
			);
			assert.ok(!body.includes(POST_TEXT));
			assert.ok(
				body.endsWith(`\n\n${SEARCH_SECTION}`),
				`${file} still offers the Context7 search`,
			);
			await Promise.all(
				["GET", "HEAD"].flatMap((method) =>
					[`${key}/`, file].map(async (path) => {
						const response = ownResponse(
							maintenanceRouter(
								new Request(`https://www.jsolly.com${path}`, {
									method,
									headers: { accept: "text/markdown" },
								}),
							),
						);
						assert.equal(response.status, 503, `${method} ${path}`);
						assert.equal(response.headers.get("vary"), "Accept");
						assert.equal(response.headers.get("link"), SEARCH_LINK);
						assert.equal(
							await response.text(),
							method === "HEAD" ? "" : body,
							`${method} ${path} serves the maintenance body`,
						);
					}),
				),
			);
		}),
	);
});

it("a maintenance build shows only the maintenance notice on every page, keeps the Context7 outline, and ships no recipe service worker or manifest", () => {
	assert.ok(
		pages.some(({ file }) => file === BLOG_PAGE),
		"the maintenance build includes the blog pages",
	);
	const contents = new Set(pages.map(({ main }) => main));
	assert.equal(
		contents.size,
		1,
		`every page's <main> holds the same maintenance notice; found ${JSON.stringify([...contents])}`,
	);
	const [notice] = contents;
	assert.ok(
		notice?.includes(MAINTENANCE_HEADING),
		`<main> is the maintenance notice: ${notice}`,
	);
	assert.deepEqual(
		pages
			.filter(({ html }) => html.includes(POST_TEXT))
			.map(({ file }) => file),
		[],
		"pages that still render post text",
	);
	assert.deepEqual(
		pages
			.filter(
				({ hasVerificationMeta, hasContext7Note }) =>
					!hasVerificationMeta || !hasContext7Note,
			)
			.map(({ file }) => file),
		[],
		"maintenance pages missing the Context7 verification tag or note",
	);
	assert.deepEqual(
		pages
			.filter(
				({ note }) =>
					note.hidden !== "true" || !note.screenReaderOnly || !note.firstInBody,
			)
			.map(({ file }) => file),
		[],
		"maintenance pages whose hidden note is exposed or displaced",
	);
	assert.deepEqual(
		pages
			.filter(
				({ firstHeading, noteHeading }) =>
					noteHeading !== null || firstHeading !== "h1",
			)
			.map(({ file }) => file),
		[],
		"maintenance pages whose own h1 is not the document's first heading",
	);
	assert.equal(workerBuilt, false, `the build wrote dist/${RECIPE_WORKER}`);
	assert.deepEqual(
		pages
			.filter(({ manifest }) => manifest?.startsWith("/recipes/"))
			.map(({ file }) => file),
		[],
		"pages that link the recipe app's manifest",
	);
	assert.deepEqual(
		pages
			.filter(({ blogPostings }) => blogPostings > 0)
			.map(({ file }) => file),
		[],
		"pages that still carry a post's BlogPosting JSON-LD",
	);
});
