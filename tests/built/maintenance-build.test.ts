import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DefaultTreeAdapterTypes } from "parse5";
import { parse } from "parse5";
import { afterAll, beforeAll, it } from "vitest";
import { z } from "zod";
import type { Routing } from "../../src/lib/edge-routing.ts";
import { siteRouter } from "../../src/lib/site-router.ts";
import { ownResponse } from "../support/routing.ts";
import { markdownHtmlFacts } from "./markdown-html.mjs";
import { exists, readBuiltPages } from "./pages.mjs";
import { createTempCopy, requireSuccess } from "./temp-copy.mjs";

// `npm run build:maintenance` (MAINTENANCE_MODE=true) takes the whole site
// offline — portfolio, blog, and recipes — while shipping no recipe service
// worker or manifest so installed recipe apps keep their offline copy.
const MAINTENANCE_HEADING = "Under Maintenance";
const POST_TEXT = "I freaking love MDN";
const BLOG_PAGE = "blog/works-cited/index.html";
const RECIPE_WORKER = "recipes/service-worker.js";
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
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

type TempCopy = Awaited<ReturnType<typeof createTempCopy>>;

interface MaintenancePageFacts {
	file: string;
	html: string;
	main: string | null;
	manifest: string | undefined;
	blogPostings: number;
	firstHeading: string | null;
	noteHeading: string | null;
	note: {
		hidden: string | null;
		screenReaderOnly: boolean;
		firstInBody: boolean;
	};
	hasVerificationMeta: boolean;
	hasContext7Note: boolean;
}

interface MaintenanceMarkdown {
	key: string;
	file: string;
	body: string;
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

function inspectContext7Meta(html: string) {
	let hasVerificationMeta = false;
	let hasContext7Note = false;
	function visit(node: DefaultTreeAdapterTypes.Node): void {
		if (
			"tagName" in node &&
			node.tagName === "meta" &&
			node.namespaceURI === HTML_NAMESPACE &&
			getAttr(node, "name") === "context7-site-verification" &&
			getAttr(node, "content") === SITE_VERIFICATION
		) {
			hasVerificationMeta = true;
		}
		if (getAttr(node, "data-context7-ask") !== null) {
			hasContext7Note = true;
		}
		if ("childNodes" in node) {
			for (const child of node.childNodes) visit(child);
		}
	}
	visit(parse(html, { scriptingEnabled: false }));
	return { hasVerificationMeta, hasContext7Note };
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
	const builtPages: { file: string; html: string }[] =
		await readBuiltPages(dist);
	pages = builtPages.map(({ file, html }) => {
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
