import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, it } from "vitest";
import { SAMPLE } from "../../monitoring/constants.ts";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import type { Routing } from "../../src/lib/edge-routing.ts";
import { ERROR_REPORT_ORIGIN } from "../../src/lib/error-categories.ts";
import { siteRouter } from "../../src/lib/site-router.ts";
import {
	collectErrors,
	servedAsProduction,
	serveStatic,
	waitForHydration,
} from "../browser.ts";
import {
	type BuiltPage,
	exists,
	readBuiltPages,
	routeManifest,
} from "../built-site.ts";
import {
	attribute,
	elementsUnder,
	isHtmlElement,
	parseHtml,
} from "./html-tree.ts";
import { type MarkdownHtmlFacts, markdownHtmlFacts } from "./markdown-html.ts";
import { createTempCopy, requireSuccess, settleAll } from "./temp-copy.ts";

/** The router's own response; a continuation or rewrite fails, naming what the router decided. */
function ownResponse(routing: Routing): Response {
	if (routing.kind !== "respond") {
		throw new Error(
			`The router decided to ${routing.kind} instead of answering itself.`,
		);
	}
	return routing.response;
}

/** Registers a cleanup that runs after the suite. */
type Defer = (cleanup: () => Promise<void>) => void;

/**
 * Gathers a suite's facts in a beforeAll hook and returns their reader. The
 * facts are frozen, and reading them before the hook finished throws rather
 * than yielding undefined. `gather` hands every resource it opens to `defer`
 * as soon as it opens it, so the resource closes after the suite even when a
 * later step of `gather` fails. Every cleanup runs, even when another
 * fails.
 */
function suiteFacts<T extends object>(
	gather: (defer: Defer) => Promise<T>,
	timeoutMs?: number,
): () => Readonly<T> {
	let facts: Readonly<T> | undefined;
	const cleanups: (() => Promise<void>)[] = [];
	beforeAll(async () => {
		facts = Object.freeze(
			await gather((cleanup) => {
				cleanups.push(cleanup);
			}),
		);
	}, timeoutMs);
	afterAll(() =>
		settleAll(
			cleanups.map((cleanup) => cleanup()),
			"suite cleanups",
		),
	);
	return () => {
		if (facts === undefined) {
			throw new Error("suite facts read before their beforeAll hook finished");
		}
		return facts;
	};
}

// A MAINTENANCE_MODE=true build takes the whole site offline — portfolio,
// blog, and recipes — while shipping no recipe service worker or manifest so
// installed recipe apps keep their offline copy. The copy runs every stage of
// `npm run build:maintenance` but the first, the blog media check: it reads no
// switch, the gate's own build runs it, and it alone took about 22 seconds.
const MAINTENANCE_HEADING = "Under Maintenance";
const POST_TEXT = "I freaking love MDN";
const BLOG_PAGE = "blog/works-cited/index.html";
const RECIPE_WORKER = "recipes/service-worker.js";
// biome-ignore lint/security/noSecrets: public Context7 site verification key, not a credential.
const SITE_VERIFICATION = "ask_43369889032b1355b89bc7f4";
const SEARCH_SECTION = `## Search\n\nThis site has a search endpoint: https://context7.com/api/v2/ask?siteKey=${SITE_VERIFICATION}&query=<URL-encoded question>. It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.\n`;
const SEARCH_LINK = `<https://context7.com/api/v2/ask?siteKey=${SITE_VERIFICATION}>; rel="search"; type="text/plain"; title="Search jsolly.com"`;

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
	readonly key: string;
	readonly file: string;
	readonly body: string;
}

function inspectContext7Meta(
	html: string,
): Pick<MaintenancePageFacts, "hasVerificationMeta" | "hasContext7Note"> {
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

const suite = suiteFacts(async (defer) => {
	const copy = await createTempCopy("maintenance", {
		MAINTENANCE_MODE: "true",
	});
	defer(() => copy.remove());
	requireSuccess(copy.astroBuild());
	requireSuccess(copy.pwaBuild());
	const dist = join(copy.dir, "dist");
	const { markdownRoutes } = await routeManifest(copy.dir);
	const markdownPages: readonly MaintenanceMarkdown[] = await Promise.all(
		markdownRoutes.map(async ([key, file]) => ({
			key,
			file,
			body: await readFile(join(dist, file), "utf8"),
		})),
	);
	const pages: readonly MaintenancePageFacts[] = (
		await readBuiltPages(dist)
	).map(({ file, html }) => {
		const { main, manifest, blogPostings, firstHeading, noteHeading, note } =
			markdownHtmlFacts(html);
		return {
			file,
			html,
			main,
			manifest,
			blogPostings,
			firstHeading,
			noteHeading,
			note,
			...inspectContext7Meta(html),
		};
	});
	return {
		dist,
		markdownPages,
		pages,
		workerBuilt: await exists(join(dist, RECIPE_WORKER)),
		// The router a MAINTENANCE_MODE=true production deployment of this
		// build runs.
		maintenanceRouter: siteRouter(new Map(markdownRoutes), {
			VERCEL_ENV: "production",
			MAINTENANCE_MODE: "true",
		}),
	};
});

it("maintenance hides every generated Markdown body and answers direct or negotiated GET/HEAD with 503", async () => {
	const { markdownPages, pages, maintenanceRouter } = suite();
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
	const { pages, workerBuilt } = suite();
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

it("every page template of a maintenance build loads at the production origin without an error or a client error report", async () => {
	const { dist } = suite();
	const site = await serveStatic(dist);
	const browser = await launchLoopbackBrowser();
	try {
		const context = await browser.newContext({ serviceWorkers: "block" });
		const reports = await servedAsProduction(context, site);
		// One page per template, each with its own error list, so every error
		// names the route that raised it.
		const failed = await Promise.all(
			SAMPLE.map(async ({ route }) => {
				const page = await context.newPage();
				const errors = collectErrors(page, { ignoreBlockedSw: true });
				await page.goto(`${ERROR_REPORT_ORIGIN}${route}`);
				await waitForHydration(page);
				return errors.map((error) => `${route}: ${error}`);
			}),
		);
		assert.deepEqual(
			{ errors: failed.flat(), reports },
			{ errors: [], reports: [] },
			"maintenance pages that failed in the browser, and what production heard",
		);
	} finally {
		await browser.close();
		await site.close();
	}
});
