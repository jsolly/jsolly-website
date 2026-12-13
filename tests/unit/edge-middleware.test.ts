import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { VercelConfig } from "@vercel/config/v1";
import { pathToRegexp } from "@vercel/routing-utils";
import ts from "typescript";
import { describe, it } from "vitest";
import retiredRecipes from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import {
	MARKDOWN_GUIDANCE,
	MARKDOWN_PATHS,
} from "../../src/content/agent-pages.ts";
import {
	BLOG_DESCRIPTION,
	JOB_TITLE,
	RECIPES_DESCRIPTION,
	ROLE,
} from "../../src/content/constants.ts";
import {
	markdownSiblingPath,
	normalizePagePath,
	preferredType,
	shouldNegotiate,
} from "../../src/lib/accept-negotiate.ts";
import type { AgentPages } from "../../src/lib/agent-response.ts";
import retiredCategories from "../../src/lib/blog/retired-categories.json" with {
	type: "json",
};
import {
	astroCsp,
	parseDirectives,
	previewResponseHeaders,
	siteHeaderPolicy,
} from "../../src/lib/csp-policy.ts";
import { createMiddleware } from "../../src/lib/edge-middleware.ts";
import { recipeBrowseDestination } from "../../src/lib/recipe-browse-route.mjs";
import { config as vercelConfig } from "../../vercel.ts";
import { PRODUCTION, siteMiddleware } from "../support/site-middleware.ts";
import { vercelRouting } from "../support/vercel-routing.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ORIGIN = "https://www.jsolly.com";

// Injected in place of src/generated/route-manifest.js so these tests never
// depend on the generated file: blog and recipe routes as the build lists
// them, decoded page key to the static sibling it wrote.
const ROUTES: ReadonlyMap<string, string> = new Map([
	["/blog", "/blog.md"],
	["/blog/Real-Post", "/blog/Real-Post.md"],
	["/blog/café-au-lait", "/blog/café-au-lait.md"],
	["/blog/c++-tips", "/blog/c++-tips.md"],
	["/recipes/greek-turkey-patties", "/recipes/greek-turkey-patties.md"],
	["/recipes/meals", "/recipes/meals.md"],
]);

const OLD_BLOG_HOST = /blogthedata\.com/u;
const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
const REVALIDATE = "public, max-age=0, must-revalidate";

// Copied from the Context7 Ask install instructions, not from constants.ts.
const SEARCH_SECTION =
	// biome-ignore lint/security/noSecrets: public site verification key, not a credential
	"## Search\n\nThis site has a search endpoint: https://context7.com/api/v2/ask?siteKey=ask_43369889032b1355b89bc7f4&query=<URL-encoded question>. It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.\n";
const SEARCH_LINK =
	// biome-ignore lint/security/noSecrets: public site verification key, not a credential
	'<https://context7.com/api/v2/ask?siteKey=ask_43369889032b1355b89bc7f4>; rel="search"; type="text/plain"; title="Search jsolly.com"';

// The whole Markdown body every agent request gets while the site is offline:
// the notice the maintenance contract promises, then the Search section.
const MAINTENANCE_BODY = `# Maintenance

jsolly.com is temporarily offline for maintenance. There is no product API. Try again later, or check [${ORIGIN}/](${ORIGIN}/) for the HTML status page.

${SEARCH_SECTION}`;

// The vercel.ts header policy with the Vercel Toolbar hosts the Preview
// deployment needs, as the toolbar documentation lists them.
const PREVIEW_HEADER_POLICY = [
	"img-src 'self' data: https://vercel.live https://vercel.com blob:",
	"style-src 'self' 'unsafe-inline' https://vercel.live",
	"font-src 'self' https://vercel.live https://assets.vercel.com",
	"base-uri 'self'",
	"form-action 'self'",
	"object-src 'none'",
	"frame-ancestors 'self'",
	"upgrade-insecure-requests",
].join("; ");

const middleware = siteMiddleware(ROUTES, PRODUCTION);

function answer(method: string, path: string, accept: string): Response {
	return middleware(
		new Request(`${ORIGIN}${path}`, { method, headers: { accept } }),
	);
}

/** What Vercel and the client see of a middleware answer, minus its body. */
interface RoutingView {
	readonly status: number;
	/** Vercel continues to the requested page or file. */
	readonly continues: boolean;
	/** The URL Vercel serves instead, or null. */
	readonly rewrite: string | null;
	readonly type: string | null;
	readonly vary: string | null;
	readonly link: string | null;
	readonly robots: string | null;
}

function routing(response: Response): RoutingView {
	return {
		status: response.status,
		...vercelRouting(response),
		type: response.headers.get("content-type"),
		vary: response.headers.get("vary"),
		link: response.headers.get("link"),
		robots: response.headers.get("x-robots-tag"),
	};
}

/** Vercel serves the static file or page unchanged. */
const PASS_THROUGH: RoutingView = {
	status: 200,
	continues: true,
	rewrite: null,
	type: null,
	vary: null,
	link: null,
	robots: null,
};

/** Vercel serves the HTML page, marked as one of the URL's negotiated variants. */
const NEGOTIATED_PAGE: RoutingView = {
	status: 200,
	continues: true,
	rewrite: null,
	type: null,
	vary: "Accept",
	link: SEARCH_LINK,
	robots: null,
};

/** Vercel serves the page's generated static `.md` sibling. */
function markdownSibling(sibling: string): RoutingView {
	return {
		...PASS_THROUGH,
		continues: false,
		rewrite: `${ORIGIN}${sibling}`,
		type: MARKDOWN_TYPE,
		vary: "Accept",
		link: SEARCH_LINK,
	};
}

const LLMS_TXT = readFileSync(resolve(ROOT, "public/llms.txt"), "utf8");

function readMiddlewareMatcher(): RegExp {
	const source = ts.createSourceFile(
		"middleware.ts",
		readFileSync(resolve(ROOT, "middleware.ts"), "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	const statement = source.statements.find(
		(node) =>
			ts.isVariableStatement(node) &&
			node.modifiers?.some(
				(modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
			) &&
			node.declarationList.declarations.some(
				(entry) => entry.name.getText(source) === "config",
			),
	);
	if (!statement || !ts.isVariableStatement(statement)) {
		throw new Error("middleware must export a literal config");
	}
	const declaration = statement.declarationList.declarations.find(
		(node) => node.name.getText(source) === "config",
	);
	if (
		!declaration?.initializer ||
		!ts.isObjectLiteralExpression(declaration.initializer)
	) {
		throw new Error("middleware config must be an object literal");
	}
	const property = declaration.initializer.properties.find(
		(node) => node.name?.getText(source) === "matcher",
	);
	if (
		!property ||
		!ts.isPropertyAssignment(property) ||
		!ts.isArrayLiteralExpression(property.initializer)
	) {
		throw new Error("middleware matcher must be an array literal");
	}
	const patterns = property.initializer.elements.map((node) => {
		if (!ts.isStringLiteral(node)) {
			throw new Error("matcher entries must be literal strings");
		}
		return node.text;
	});
	if (patterns.length === 0) {
		throw new Error("middleware matcher must not be empty");
	}
	// Match Vercel's getRegExpFromMatchers: joins pathToRegexp().source without flags.
	// biome-ignore lint/style/useUnicodeRegex: reproduce Vercel getRegExpFromMatchers exactly, including flag loss.
	return new RegExp(
		patterns
			.map((pattern) => pathToRegexp("middleware-matcher-test", pattern).source)
			.join("|"),
	);
}

function resolveLocalModule(
	from: string,
	specifier: string,
): string | undefined {
	const candidatePath = resolve(dirname(from), specifier);
	return [candidatePath, candidatePath.replace(/\.js$/u, ".ts")].find(
		(candidate) => existsSync(candidate) && statSync(candidate).isFile(),
	);
}

interface LocalImportRecord {
	specifier: string;
	hasAttributes: boolean;
	statementText: string;
}

function collectLocalImports(file: string): LocalImportRecord[] {
	const source = ts.createSourceFile(
		file,
		readFileSync(file, "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	const imports: LocalImportRecord[] = [];
	const visit = (node: ts.Node) => {
		if (
			(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier) &&
			node.moduleSpecifier.text.startsWith(".")
		) {
			imports.push({
				specifier: node.moduleSpecifier.text,
				hasAttributes: node.attributes !== undefined,
				statementText: node.getText(source).trim(),
			});
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword
		) {
			const [firstArg, secondArg] = node.arguments;
			if (
				firstArg &&
				ts.isStringLiteral(firstArg) &&
				firstArg.text.startsWith(".")
			) {
				imports.push({
					specifier: firstArg.text,
					hasAttributes: secondArg !== undefined,
					statementText: node.getText(source).trim(),
				});
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return imports;
}

describe("Accept content negotiation and path normalization", () => {
	it("selects HTML or Markdown according to RFC 9110 q-values and defaults", () => {
		assert.equal(preferredType(null), "text/html");
		assert.equal(preferredType(""), "text/html");
		assert.equal(preferredType("*/*"), "text/html");
		assert.equal(
			preferredType("text/markdown, text/html, */*"),
			"text/markdown",
		);
		assert.equal(
			preferredType("text/html;q=0.8, text/markdown;q=1"),
			"text/markdown",
		);
		assert.equal(
			preferredType("text/markdown;q=0.1, text/html;q=0.9"),
			"text/html",
		);
		assert.equal(preferredType("text/html;q=0, */*;q=1"), "text/markdown");
		assert.equal(preferredType("application/json"), null);
		assert.equal(preferredType("text/html;q=0, text/markdown;q=0"), null);
	});

	it("normalizes trailing slashes and .md siblings consistently", () => {
		assert.equal(normalizePagePath("/"), "/");
		assert.equal(normalizePagePath("/about/"), "/about");
		assert.equal(normalizePagePath("/about.md"), "/about");
		assert.equal(normalizePagePath("/about.MD"), "/about");
		assert.equal(normalizePagePath("/about.md/"), "/about");
		assert.equal(normalizePagePath("/index.md"), "/");
		assert.equal(normalizePagePath("/index"), "/index");
		assert.equal(markdownSiblingPath("/"), "/index.md");
		assert.equal(markdownSiblingPath("/contact/"), "/contact.md");
	});

	it.for([
		["GET", "/"],
		["GET", "/about/"],
		["HEAD", "/about.md"],
		["GET", "/no-such-page"],
		["GET", "/apiculture/"],
		["GET", "/blog/Real-Post/"],
		["GET", "/recipes/greek-turkey-patties/"],
		["GET", "/blog/nope/"],
		["GET", "/recipes/nope/"],
	] as const)("negotiates the document route %s %s", ([method, path]) => {
		assert.equal(shouldNegotiate(path, method), true);
	});

	it.for([
		["GET", "/llms.txt"],
		["GET", "/robots.txt"],
		["GET", "/John-Solly-Resume.pdf"],
		["GET", "/_astro/foo.js"],
		["POST", "/"],
		["GET", "/recipes/data/recipe-library.md"],
		["GET", "/blog/x.avif"],
		["GET", "/api/recipe-browse"],
		["GET", "/api/recipe-browse/"],
		["GET", "/api/other.md"],
	] as const)("never negotiates %s %s", ([method, path]) => {
		assert.equal(shouldNegotiate(path, method), false);
	});
});

describe("Agent Markdown responses, rewrites, and exemptions", () => {
	it("serves inline portfolio Markdown with Vary: Accept, revalidation cache-control, and on-site links", async () => {
		const home = answer("GET", "/", "text/markdown");
		assert.equal(home.status, 200);
		assert.equal(home.headers.get("content-type"), MARKDOWN_TYPE);
		assert.equal(home.headers.get("vary"), "Accept");
		assert.equal(home.headers.get("cache-control"), REVALIDATE);
		const homeBody = await home.text();
		assert.match(homeBody, /^# Hi, I'm John Solly/mu);
		assert.ok(homeBody.includes(`](${ORIGIN}/blog/)`));
		assert.ok(homeBody.includes(`](${ORIGIN}/recipes/)`));
		assert.doesNotMatch(homeBody, OLD_BLOG_HOST);

		const readPortfolioBody = (path: string) => {
			const res = answer("GET", path, "text/markdown");
			assert.equal(res.status, 200, path);
			return res.text();
		};
		const [aboutBody, contactBody, termsBody] = await Promise.all([
			readPortfolioBody("/about/"),
			readPortfolioBody("/contact/"),
			readPortfolioBody("/terms/"),
		]);
		assert.match(aboutBody, /^# John Solly/mu);
		assert.ok(aboutBody.includes(`](${ORIGIN}/blog/)`));
		assert.ok(aboutBody.includes(`](${ORIGIN}/recipes/)`));
		assert.doesNotMatch(aboutBody, OLD_BLOG_HOST);
		assert.match(contactBody, /^# Contact John Solly/mu);
		assert.doesNotMatch(contactBody, OLD_BLOG_HOST);
		assert.match(termsBody, /^# Terms of Service/mu);
		assert.match(termsBody, /You may visit, read, copy, share, and reuse/u);
	});

	it.for(["text/html", "application/json"])(
		"serves an explicit .md sibling as Markdown even for Accept: %s",
		async (accept) => {
			const res = answer("GET", "/about.md", accept);
			assert.equal(res.status, 200);
			assert.equal(res.headers.get("content-type"), MARKDOWN_TYPE);
			assert.match(await res.text(), /^# John Solly/mu);
		},
	);

	it("answers HEAD with Markdown headers and an empty body", async () => {
		const head = answer("HEAD", "/", "text/markdown");
		assert.equal(head.status, 200);
		assert.equal(head.headers.get("content-type"), MARKDOWN_TYPE);
		assert.equal(await head.text(), "");
	});

	it("passes a browser's HTML Accept through to the page, with Vary: Accept and the search Link", () => {
		assert.deepEqual(
			routing(
				answer(
					"GET",
					"/",
					"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
				),
			),
			NEGOTIATED_PAGE,
		);
	});

	it("answers an unacceptable Accept with 406 and Vary: Accept, but no search Link", async () => {
		const rejected = answer("GET", "/", "application/json");
		assert.deepEqual(routing(rejected), {
			...PASS_THROUGH,
			status: 406,
			continues: false,
			type: "text/plain; charset=utf-8",
			vary: "Accept",
		});
		assert.equal(
			await rejected.text(),
			"Not Acceptable. This resource is available as text/html or text/markdown.",
		);

		const headRejected = answer("HEAD", "/blog/", "application/json");
		assert.equal(headRejected.status, 406);
		assert.equal(await headRejected.text(), "");
	});

	it.for([
		["/blog/", "/blog.md"],
		["/blog/Real-Post/", "/blog/Real-Post.md"],
		["/blog/Real-Post", "/blog/Real-Post.md"],
		["/recipes/greek-turkey-patties/", "/recipes/greek-turkey-patties.md"],
		["/blog/caf%C3%A9-au-lait/", "/blog/caf%C3%A9-au-lait.md"],
		["/blog/c%2B%2B-tips/", "/blog/c%2B%2B-tips.md"],
	] as const)(
		"rewrites Markdown requests for %s to its static sibling %s, and keeps HTML and 406 on the page",
		([path, sibling]) => {
			assert.deepEqual(
				routing(answer("GET", path, "text/markdown")),
				markdownSibling(sibling),
			);
			assert.equal(answer("GET", path, "application/json").status, 406);
			assert.deepEqual(
				routing(answer("GET", path, "text/html")),
				NEGOTIATED_PAGE,
			);
		},
	);

	it("serves a requested static sibling in place as Markdown, and leaves non-GET requests to it alone", () => {
		assert.deepEqual(
			routing(answer("GET", "/blog/Real-Post.md", "application/json")),
			{
				...PASS_THROUGH,
				type: MARKDOWN_TYPE,
				vary: "Accept",
				link: SEARCH_LINK,
			},
		);
		assert.deepEqual(
			routing(
				middleware(
					new Request(`${ORIGIN}/blog/Real-Post.md`, { method: "POST" }),
				),
			),
			PASS_THROUGH,
		);
	});

	it.for([
		"/no-such-page",
		"/blog/nope/",
		"/blog/real-post/",
		"/recipes/nope/",
		"/blog%2FReal-Post/",
		"/blog%5CReal-Post/",
		"/blog/%E0%A4%A/",
		"/recipes/data/nope/",
	])(
		"answers %s with the Markdown 404 and its recovery links",
		async (path) => {
			const res = answer("GET", path, "text/markdown");
			assert.equal(res.status, 404);
			assert.equal(res.headers.get("content-type"), MARKDOWN_TYPE);
			const body = await res.text();
			assert.match(body, /^# Not found/mu);
			assert.match(body, /llms\.txt/u);
			assert.match(body, /sitemap-index\.xml/u);
		},
	);

	const ANY_ACCEPT = ["application/json", "text/markdown", "text/html"];
	const FEED_ACCEPT = [
		"application/rss+xml",
		"application/atom+xml",
		"text/markdown",
	];
	it.for([
		...["/api/recipe-browse", "/api/recipe-browse/", "/api/other.md"].flatMap(
			(path) => ANY_ACCEPT.map((accept) => [path, accept] as const),
		),
		...ANY_ACCEPT.map(
			(accept) => ["/recipes/data/recipe-library.md", accept] as const,
		),
		...[
			"/_astro/example.md",
			"/images/example.md",
			"/scripts/example.md",
			"/favicons/example.md",
			"/blog/x.avif",
			"/recipes/media/chicken-posole-960.avif",
			"/blog/media/clip.mp4",
		].flatMap((path) => ANY_ACCEPT.map((accept) => [path, accept] as const)),
		...[
			"/blog/rss.xml",
			"/blog/atom.xml",
			"/sitemap-index.xml",
			"/sitemap-0.xml",
			"/robots.txt",
			"/.well-known/security.txt",
			"/pgp-key.txt",
		].flatMap((path) => FEED_ACCEPT.map((accept) => [path, accept] as const)),
	])("passes %s (Accept: %s) through untouched", ([path, accept]) => {
		assert.deepEqual(routing(answer("GET", path, accept)), PASS_THROUGH);
	});
});

describe("Maintenance mode", () => {
	const offline = siteMiddleware(ROUTES, {
		VERCEL_ENV: "production",
		MAINTENANCE_MODE: "true",
	});
	const NOTICE: RoutingView = {
		status: 503,
		continues: false,
		rewrite: null,
		type: MARKDOWN_TYPE,
		vary: "Accept",
		link: SEARCH_LINK,
		robots: null,
	};
	const request = (method: string, path: string, accept: string) =>
		offline(new Request(`${ORIGIN}${path}`, { method, headers: { accept } }));

	it.for([
		["/about/", "text/markdown"],
		["/about.md", "text/html"],
		["/blog/Real-Post/", "text/markdown"],
		["/no-such-page", "text/markdown"],
	] as const)(
		"answers %s (Accept: %s) with only the 503 maintenance notice",
		async ([path, accept]) => {
			const res = request("GET", path, accept);
			assert.deepEqual(routing(res), NOTICE);
			assert.equal(await res.text(), MAINTENANCE_BODY);
		},
	);

	it("answers HEAD with the notice's headers and an empty body", async () => {
		const head = request("HEAD", "/about/", "text/markdown");
		assert.deepEqual(routing(head), NOTICE);
		assert.equal(await head.text(), "");
	});

	it("still refuses an unacceptable Accept with 406, before the notice", async () => {
		const rejected = request("GET", "/about/", "image/png");
		assert.deepEqual(routing(rejected), {
			status: 406,
			continues: false,
			rewrite: null,
			type: "text/plain; charset=utf-8",
			vary: "Accept",
			link: null,
			robots: null,
		});
		assert.equal(
			await rejected.text(),
			"Not Acceptable. This resource is available as text/html or text/markdown.",
		);
	});

	it("still sends HTML requests to the built maintenance page", () => {
		assert.deepEqual(
			routing(request("GET", "/about/", "text/html")),
			NEGOTIATED_PAGE,
		);
	});
});

describe("Deployment environment the middleware entry module reads", () => {
	it.for([undefined, "false"])(
		"serves live Markdown for MAINTENANCE_MODE=%s",
		(value) => {
			const live = siteMiddleware(ROUTES, {
				VERCEL_ENV: undefined,
				MAINTENANCE_MODE: value,
			});
			assert.equal(
				live(
					new Request(`${ORIGIN}/about/`, {
						method: "GET",
						headers: { accept: "text/markdown" },
					}),
				).status,
				200,
			);
		},
	);

	it.for(["1", "TRUE", "yes", ""])(
		"refuses to start with MAINTENANCE_MODE=%j",
		(value) => {
			assert.throws(
				() =>
					siteMiddleware(ROUTES, {
						VERCEL_ENV: "production",
						MAINTENANCE_MODE: value,
					}),
				{
					name: "Error",
					message: `MAINTENANCE_MODE must be "true" or "false", but is ${JSON.stringify(value)}.`,
				},
			);
		},
	);

	it.for(["Preview", "staging", ""])(
		"refuses to start with VERCEL_ENV=%j",
		(value) => {
			assert.throws(
				() =>
					siteMiddleware(ROUTES, {
						VERCEL_ENV: value,
						MAINTENANCE_MODE: "false",
					}),
				{
					name: "Error",
					message: `VERCEL_ENV must be "production", "preview" or "development", but is ${JSON.stringify(value)}.`,
				},
			);
		},
	);
});

describe("Injected content and route manifest", () => {
	// A stand-in for the published content: every body is a literal, so each
	// answer shows exactly which part of the seam it came from.
	const pages: AgentPages = {
		page: (pageKey, origin) =>
			pageKey === "/colophon" ? `# Colophon at ${origin}\n` : undefined,
		notFound: (origin) => `# Missing at ${origin}\n`,
		maintenance: (origin) => `# Away at ${origin}\n`,
		withSearch: (body) => `${body}\n## Find\n`,
		searchLink: '<https://search.example/>; rel="search"',
	};
	const site = (maintenance: boolean) =>
		createMiddleware({
			markdownRoutes: new Map([["/notes", "/notes.md"]]),
			pages,
			retiredPaths: new Set(),
			pageHeaders: {},
			maintenance,
		});
	const markdown = (path: string) =>
		new Request(`${ORIGIN}${path}`, {
			method: "GET",
			headers: { accept: "text/markdown" },
		});

	it.for([
		["/colophon/", false, 200, `# Colophon at ${ORIGIN}\n\n## Find\n`],
		["/elsewhere/", false, 404, `# Missing at ${ORIGIN}\n\n## Find\n`],
		["/colophon/", true, 503, `# Away at ${ORIGIN}\n\n## Find\n`],
	] as const)(
		"answers %s (maintenance %s) with %i and the injected body",
		async ([path, maintenance, status, body]) => {
			const res = site(maintenance)(markdown(path));
			assert.equal(res.status, status);
			assert.equal(
				res.headers.get("link"),
				'<https://search.example/>; rel="search"',
			);
			assert.equal(await res.text(), body);
		},
	);

	it("rewrites to the injected route's sibling with the injected search Link", () => {
		assert.deepEqual(routing(site(false)(markdown("/notes/"))), {
			status: 200,
			continues: false,
			rewrite: `${ORIGIN}/notes.md`,
			type: MARKDOWN_TYPE,
			vary: "Accept",
			link: '<https://search.example/>; rel="search"',
			robots: null,
		});
	});

	it.for(["", "/notes", "notes.md", "/.md"])(
		"refuses a route manifest that maps a page to %j",
		(sibling) => {
			assert.throws(
				() =>
					createMiddleware({
						markdownRoutes: new Map([["/notes", sibling]]),
						pages,
						retiredPaths: new Set(),
						pageHeaders: {},
						maintenance: false,
					}),
				{
					name: "Error",
					message: `The Markdown route for "/notes" must be an absolute .md path, but is ${JSON.stringify(sibling)}.`,
				},
			);
		},
	);
});

describe("Retired pages and native recipe browse submissions", () => {
	const retiredPages = [
		...retiredRecipes.map(({ id }) => `/recipes/${id}/`),
		...retiredCategories.map(({ slug }) => `/blog/category/${slug}/`),
	];

	it("has retired recipes and categories to check", () => {
		assert.ok(retiredRecipes.length > 0 && retiredCategories.length > 0);
	});

	it.for(
		retiredPages.flatMap((path) =>
			(
				[
					[path, "text/html"],
					[path, "text/markdown"],
					[`${path.slice(0, -1)}.md`, "*/*"],
					[path, "application/json"],
				] as const
			).flatMap(([url, accept]) =>
				["GET", "HEAD"].map((method) => [method, url, accept] as const),
			),
		),
	)("marks %s %s (Accept: %s) noindex", ([method, url, accept]) => {
		assert.equal(
			answer(method, url, accept).headers.get("x-robots-tag"),
			"noindex",
		);
	});

	it.for(
		["/recipes/greek-turkey-patties/", "/blog/category/Geodev/"].flatMap(
			(path) =>
				["text/html", "text/markdown"].map((accept) => [path, accept] as const),
		),
	)("leaves the active page %s (Accept: %s) indexable", ([path, accept]) => {
		assert.equal(answer("GET", path, accept).headers.get("x-robots-tag"), null);
	});

	const fishSearch = `/recipes/meals/?${new URLSearchParams({ browse: "1", q: "fish" })}`;

	it.for(["GET", "HEAD"])(
		"rewrites an explicit %s collection search to the browse function, uncached, with Vary: Accept and the search Link",
		(method) => {
			const res = middleware(
				new Request(`${ORIGIN}${fishSearch}`, {
					method,
					headers: { accept: "text/html" },
				}),
			);
			assert.deepEqual(routing(res), {
				...PASS_THROUGH,
				continues: false,
				rewrite: `${ORIGIN}/api/recipe-browse/?browse=1&q=fish&path=%2Frecipes%2Fmeals%2F`,
				vary: "Accept",
				link: SEARCH_LINK,
			});
			assert.equal(res.headers.get("cache-control"), "no-store");
		},
	);

	it("negotiates Markdown before the browse rewrite", () => {
		assert.deepEqual(
			routing(answer("GET", fishSearch, "text/markdown")),
			markdownSibling("/recipes/meals.md"),
		);
	});
});

describe("Context7 Ask search discovery and public/llms.txt parity", () => {
	it.for([
		["/about/", 200],
		["/no-such-page", 404],
	] as const)(
		"ends the Markdown answer for %s (%i) with the Search section, offered once, and the search Link",
		async ([path, status]) => {
			const res = answer("GET", path, "text/markdown");
			assert.equal(res.status, status);
			assert.equal(res.headers.get("link"), SEARCH_LINK);
			const body = await res.text();
			assert.equal(
				body.slice(-SEARCH_SECTION.length - 2),
				`\n\n${SEARCH_SECTION}`,
			);
			assert.equal(body.split("This site has a search endpoint").length, 2);
		},
	);

	it.for(["GET", "HEAD"])(
		"sends the search Link with a %s rewrite to a static sibling",
		(method) => {
			assert.deepEqual(
				routing(
					answer(method, "/recipes/greek-turkey-patties/", "text/markdown"),
				),
				markdownSibling("/recipes/greek-turkey-patties.md"),
			);
		},
	);

	it("keeps public/llms.txt aligned with site descriptions, portfolio .md siblings, and Context7 search guidance", () => {
		for (const text of [
			JOB_TITLE,
			ROLE,
			BLOG_DESCRIPTION,
			RECIPES_DESCRIPTION,
			MARKDOWN_GUIDANCE,
		]) {
			assert.ok(LLMS_TXT.includes(text), `llms.txt says "${text}"`);
		}
		for (const sibling of MARKDOWN_PATHS.map(markdownSiblingPath)) {
			assert.ok(
				LLMS_TXT.includes(`\`${sibling}\``),
				`llms.txt lists the ${sibling} sibling`,
			);
		}
		assert.doesNotMatch(LLMS_TXT, OLD_BLOG_HOST);

		const searchIndex = LLMS_TXT.indexOf(SEARCH_SECTION);
		assert.ok(searchIndex > 0, "llms.txt carries the Search section verbatim");
		assert.ok(
			searchIndex < LLMS_TXT.indexOf("## When to use this"),
			"the Search section comes before usage guidance",
		);
	});
});

describe("Content-Security-Policy configuration for production and Preview", () => {
	it.for([undefined, "production", "development"] as const)(
		"keeps the strict same-origin meta policy for VERCEL_ENV=%s",
		(vercelEnv) => {
			assert.deepEqual(astroCsp(vercelEnv), {
				directives: ["default-src 'self'"],
				styleDirective: { resources: ["'self'", "'unsafe-inline'"] },
			});
		},
	);

	it("adds the exact Vercel Toolbar directives to Preview Astro meta CSP", () => {
		const csp = astroCsp("preview");
		const directives = new Map<string, string[]>(
			(csp.directives ?? []).map((directive) => {
				const [name = "", ...sources] = directive.split(" ");
				return [name, sources];
			}),
		);
		const resourceStrings = (
			resources: readonly (string | { resource: string })[] | undefined,
		) =>
			(resources ?? []).map((entry) =>
				typeof entry === "string" ? entry : entry.resource,
			);
		directives.set(
			"script-src",
			resourceStrings(csp.scriptDirective?.resources),
		);
		directives.set("style-src", resourceStrings(csp.styleDirective?.resources));

		const expected: Record<string, string[]> = {
			"default-src": ["'self'"],
			"script-src": ["'self'", "https://vercel.live"],
			"connect-src": [
				"'self'",
				"https://vercel.live",
				"wss://ws-us3.pusher.com",
			],
			"frame-src": ["'self'", "https://vercel.live"],
			"img-src": [
				"'self'",
				"blob:",
				"data:",
				"https://vercel.com",
				"https://vercel.live",
			],
			"font-src": [
				"'self'",
				"https://assets.vercel.com",
				"https://vercel.live",
			],
			"style-src": ["'self'", "'unsafe-inline'", "https://vercel.live"],
		};

		const lexSort = (values: string[]) =>
			values.toSorted((left, right) =>
				left < right ? -1 : left > right ? 1 : 0,
			);

		assert.deepEqual(
			lexSort([...directives.keys()]),
			lexSort(Object.keys(expected)),
		);
		for (const [name, sources] of Object.entries(expected)) {
			assert.deepEqual(
				lexSort(directives.get(name) ?? []),
				lexSort(sources),
				name,
			);
		}
	});

	it("widens the vercel.ts header policy with the Vercel Toolbar hosts on Preview", () => {
		assert.deepEqual(previewResponseHeaders("preview", vercelConfig), {
			"Content-Security-Policy": PREVIEW_HEADER_POLICY,
		});
	});

	it.for([undefined, "production", "development"] as const)(
		"adds no page headers for VERCEL_ENV=%s",
		(vercelEnv) => {
			assert.deepEqual(previewResponseHeaders(vercelEnv, vercelConfig), {});
		},
	);

	describe("on a Preview deployment", () => {
		const preview = siteMiddleware(ROUTES, {
			VERCEL_ENV: "preview",
			MAINTENANCE_MODE: undefined,
		});

		it.for([
			["an HTML page", `${ORIGIN}/about/`],
			["a browse rewrite", `${ORIGIN}/recipes/?browse=1`],
		] as const)("sends the widened policy on %s", ([, url]) => {
			assert.equal(
				preview(
					new Request(url, { headers: { accept: "text/html" } }),
				).headers.get("content-security-policy"),
				PREVIEW_HEADER_POLICY,
			);
		});

		it("sends no page policy with Markdown answers", () => {
			assert.equal(
				preview(
					new Request(`${ORIGIN}/about/`, {
						headers: { accept: "text/markdown" },
					}),
				).headers.get("content-security-policy"),
				null,
			);
		});
	});

	it.for([
		["an HTML page", `${ORIGIN}/about/`],
		["a browse rewrite", `${ORIGIN}/recipes/?browse=1`],
	] as const)("sends no policy of its own on %s in production", ([, url]) => {
		assert.equal(
			middleware(
				new Request(url, { headers: { accept: "text/html" } }),
			).headers.get("content-security-policy"),
			null,
		);
	});

	const cspRule = (source: string) => ({
		source,
		headers: [{ key: "Content-Security-Policy", value: "img-src 'self'" }],
	});

	it("reads the one vercel.ts CSP rule, on every route", () => {
		assert.equal(
			siteHeaderPolicy({ headers: [cspRule("/(.*)")] }),
			"img-src 'self'",
		);
	});

	it.for<readonly [string, VercelConfig]>([
		["no headers at all", {}],
		["no CSP rule", { headers: [] }],
		["a CSP rule on only some routes", { headers: [cspRule("/blog/(.*)")] }],
		["two CSP rules", { headers: [cspRule("/(.*)"), cspRule("/(.*)")] }],
	])("rejects a vercel.ts with %s", ([, config]) => {
		assert.throws(() => siteHeaderPolicy(config), {
			message:
				'vercel.ts must send exactly one Content-Security-Policy, on "/(.*)"',
		});
	});

	it("parses a policy into case-insensitive directives and rejects a repeated directive browsers would ignore", () => {
		assert.deepEqual(
			[
				...parseDirectives(
					" IMG-SRC 'self'  data: ;; upgrade-insecure-requests; ",
				),
			],
			[
				["img-src", ["'self'", "data:"]],
				["upgrade-insecure-requests", []],
			],
		);
		assert.throws(
			() => parseDirectives("img-src 'self'; Img-Src data:"),
			/img-src appears twice/u,
		);
	});
});

describe("Native recipe browse routing", () => {
	it.for(
		["/recipes/", "/recipes/meals/", "/recipes/smoothies/"].flatMap((path) =>
			["GET", "HEAD"].map((method) => [method, path] as const),
		),
	)(
		"rewrites an explicit %s submission on %s and overwrites any supplied path parameter",
		([method, path]) => {
			const destination = recipeBrowseDestination(
				new Request(
					`https://example.test${path}?browse=1&q=fish&path=/secrets`,
					{ method },
				),
			);
			assert.equal(destination?.pathname, "/api/recipe-browse/");
			assert.equal(destination?.searchParams.get("path"), path);
			assert.equal(destination?.searchParams.get("q"), "fish");
		},
	);

	it.for([
		["GET", "/recipes/meals/"],
		["GET", "/recipes/meals/?browse=0"],
		["GET", "/recipes/meals.md?browse=1"],
		["GET", "/recipes/data/recipe-library.json?browse=1"],
		["GET", "/recipes/fish/?browse=1"],
		["GET", "/api/recipe-browse/?browse=1"],
		["POST", "/recipes/?browse=1"],
	] as const)("leaves %s %s alone", ([method, path]) => {
		assert.equal(
			recipeBrowseDestination(
				new Request(`https://example.test${path}`, { method }),
			),
			null,
		);
	});
});

describe("Vercel middleware matcher and Edge bundling constraints", () => {
	const matcher = readMiddlewareMatcher();

	it.for([
		"/",
		"/about/",
		"/about.md",
		"/about.MD",
		"/about.md/",
		"/blog/",
		"/blog/Real-Post/",
		"/blog/Real-Post.md",
		"/blog/category/uncategorized/",
		"/recipes/retired-recipe/",
		"/recipes/meals/",
		"/recipes/smoothies/",
		"/recipes/meals.md",
		"/recipes/data/nope/",
		"/recipes/data/",
		"/no-such-page",
		"/no-such-page.md",
		"/blog/caf%C3%A9/",
		"/blog/c%2B%2B/",
		"/blog/%E0%A4%A/",
	])("runs the middleware for %s", (path) => {
		assert.equal(matcher.test(path), true);
	});

	it.for([
		"/api/recipe-browse/",
		"/api/other.md",
		"/_astro/chunk.js",
		"/_astro/notes.md",
		"/images/notes.md",
		"/scripts/notes.md",
		"/favicons/notes.md",
		"/recipes/data/recipe-library.md",
		"/recipes/data/recipe-library.md/",
		"/recipes/data/recipe.json",
		"/recipes/media/chicken-960.webp",
		"/recipes/service-worker.js",
		"/recipes/pwa/manifest.webmanifest",
		"/blog/rss.xml",
		"/blog/atom.xml",
		"/blog/media/hero.png",
		"/release.json",
		"/sitemap-index.xml",
		"/.well-known/security.txt",
		"/llms.txt",
		"/robots.txt",
	])("serves %s without the middleware", (path) => {
		assert.equal(matcher.test(path), false);
	});

	it("agrees with shouldNegotiate across path variants and bypasses every non-Markdown checked-in public file", () => {
		for (const prefix of [
			"/",
			"/blog/",
			"/recipes/",
			"/recipes/data/",
			"/api/",
			"/_astro/",
			"/images/",
			"/scripts/",
			"/favicons/",
			"/API/",
			"/apiculture/",
		]) {
			for (const name of [
				"",
				"page",
				"page.md",
				"page.MD",
				"page.mD",
				"page.json",
				"page.v2.md",
				"page.",
				"page%2Emd",
				"dir.v1/page",
			]) {
				for (const ending of ["", "/", "//"]) {
					const path = `${prefix}${name}${ending}`;
					for (const method of ["GET", "HEAD"]) {
						assert.equal(
							matcher.test(path),
							shouldNegotiate(path, method),
							`${method} ${path}`,
						);
					}
				}
			}
		}

		const publicDir = resolve(ROOT, "public");
		for (const entry of readdirSync(publicDir, {
			recursive: true,
			withFileTypes: true,
		})) {
			if (!entry.isFile()) continue;
			const absolute = resolve(entry.parentPath, entry.name);
			const path = `/${absolute.slice(publicDir.length + 1)}`;
			assert.equal(matcher.test(path), shouldNegotiate(path, "GET"), path);
			assert.equal(
				matcher.test(path) && !path.endsWith(".md"),
				false,
				`${path} is a static resource or Markdown page`,
			);
		}
	});

	it("uses no import attributes or .ts specifiers across middleware.ts and its transitive local imports (AST)", () => {
		const pending = [resolve(ROOT, "middleware.ts")];
		const seen = new Set<string>();
		while (pending.length > 0) {
			const file = pending.pop();
			if (!file || seen.has(file)) continue;
			seen.add(file);
			if (!/\.(?:ts|mjs|js)$/u.test(file)) continue;
			for (const record of collectLocalImports(file)) {
				assert.equal(
					record.hasAttributes,
					false,
					`${relative(ROOT, file)}: ${record.statementText}`,
				);
				assert.equal(
					record.specifier.endsWith(".ts"),
					false,
					`${relative(ROOT, file)}: use .js instead of .ts for Vercel Edge bundling (${record.statementText})`,
				);
				const target = resolveLocalModule(file, record.specifier);
				if (target) pending.push(target);
			}
		}
		assert.ok(
			seen.has(resolve(ROOT, "vercel.ts")),
			"middleware reads vercel.ts",
		);
		assert.ok(
			seen.has(resolve(ROOT, "src/content/agent-pages.ts")),
			"middleware reads src/content/agent-pages.ts",
		);
	});
});
