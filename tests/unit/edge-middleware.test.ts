import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToRegexp } from "@vercel/routing-utils";
import ts from "typescript";
import { describe, it } from "vitest";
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
import { agentResponse } from "../../src/lib/agent-response.ts";
import {
	astroCsp,
	previewResponseHeaders,
	siteHeaderPolicy,
} from "../../src/lib/csp-policy.ts";
import { recipeBrowseDestination } from "../../src/lib/recipe-browse-route.mjs";
import { config as vercelConfig } from "../../vercel.ts";
import { withQuarantinedEnv } from "../support/quarantine.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ORIGIN = "https://www.jsolly.com";

// Injected in place of src/generated/route-manifest.js so these tests never
// depend on the generated file: blog and recipe routes as the build lists them.
const ROUTES = new Map(
	[
		"/blog/",
		"/blog/Real-Post/",
		"/blog/café-au-lait/",
		"/blog/c++-tips/",
		"/recipes/chicken-posole/",
	].map((path) => [normalizePagePath(path), markdownSiblingPath(path)]),
);

const OLD_BLOG_HOST = /blogthedata\.com/u;

// Copied from the Context7 Ask install instructions, not from constants.ts.
const SEARCH_SECTION =
	// biome-ignore lint/security/noSecrets: public site verification key, not a credential
	"## Search\n\nThis site has a search endpoint: https://context7.com/api/v2/ask?siteKey=ask_43369889032b1355b89bc7f4&query=<URL-encoded question>. It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.\n";
const SEARCH_LINK =
	// biome-ignore lint/security/noSecrets: public site verification key, not a credential
	'<https://context7.com/api/v2/ask?siteKey=ask_43369889032b1355b89bc7f4>; rel="search"; type="text/plain"; title="Search jsolly.com"';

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

	it("negotiates document routes while skipping static files, API routes, and non-GET methods", () => {
		for (const [path, method] of [
			["/", "GET"],
			["/about/", "GET"],
			["/about.md", "HEAD"],
			["/no-such-page", "GET"],
			["/apiculture/", "GET"],
			["/blog/Real-Post/", "GET"],
			["/recipes/chicken-posole/", "GET"],
			["/blog/nope/", "GET"],
			["/recipes/nope/", "GET"],
		] as const) {
			assert.equal(shouldNegotiate(path, method), true, `${method} ${path}`);
		}
		for (const [path, method] of [
			["/llms.txt", "GET"],
			["/robots.txt", "GET"],
			["/John-Solly-Resume.pdf", "GET"],
			["/_astro/foo.js", "GET"],
			["/", "POST"],
			["/recipes/data/recipe-library.md", "GET"],
			["/blog/x.avif", "GET"],
			["/api/recipe-browse", "GET"],
			["/api/recipe-browse/", "GET"],
			["/api/other.md", "GET"],
		] as const) {
			assert.equal(shouldNegotiate(path, method), false, `${method} ${path}`);
		}
	});
});

describe("Agent Markdown responses, rewrites, and exemptions", () => {
	const request = (path: string, accept: string, method = "GET") =>
		new Request(`${ORIGIN}${path}`, { method, headers: { accept } });

	it("serves inline portfolio Markdown with Vary: Accept, revalidation cache-control, and on-site links", async () => {
		const home = agentResponse(request("/", "text/markdown"), ROUTES);
		assert.ok(home);
		assert.equal(home.status, 200);
		assert.match(home.headers.get("content-type") ?? "", /text\/markdown/u);
		assert.match(home.headers.get("vary") ?? "", /Accept/iu);
		assert.equal(
			home.headers.get("cache-control"),
			"public, max-age=0, must-revalidate",
		);
		const homeBody = await home.text();
		assert.match(homeBody, /^# Hi, I'm John Solly/mu);
		assert.ok(homeBody.includes(`](${ORIGIN}/blog/)`));
		assert.ok(homeBody.includes(`](${ORIGIN}/recipes/)`));
		assert.doesNotMatch(homeBody, OLD_BLOG_HOST);

		const readPortfolioBody = (path: string) => {
			const res = agentResponse(request(path, "text/markdown"), ROUTES);
			assert.ok(res, path);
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

	it("serves explicit .md siblings regardless of Accept and returns empty HEAD bodies", async () => {
		for (const accept of ["text/html", "application/json"]) {
			const res = agentResponse(request("/about.md", accept), ROUTES);
			assert.ok(res, accept);
			assert.equal(res.status, 200, accept);
			assert.match(res.headers.get("content-type") ?? "", /text\/markdown/u);
			// biome-ignore lint/performance/noAwaitInLoops: checking two sequential responses
			assert.match(await res.text(), /^# John Solly/mu);
		}

		const head = agentResponse(request("/", "text/markdown", "HEAD"), ROUTES);
		assert.ok(head);
		assert.equal(head.status, 200);
		assert.match(head.headers.get("content-type") ?? "", /text\/markdown/u);
		assert.equal(await head.text(), "");
	});

	it("falls through for browser HTML Accept and returns 406 with Vary: Accept when unacceptable", async () => {
		assert.equal(
			agentResponse(
				request(
					"/",
					"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
				),
				ROUTES,
			),
			null,
		);

		const rejected = agentResponse(request("/", "application/json"), ROUTES);
		assert.ok(rejected);
		assert.equal(rejected.status, 406);
		assert.match(rejected.headers.get("vary") ?? "", /Accept/iu);

		const headRejected = agentResponse(
			request("/blog/", "application/json", "HEAD"),
			ROUTES,
		);
		assert.equal(headRejected?.status, 406);
		assert.equal(await headRejected?.text(), "");
	});

	it("serves 503 Maintenance Markdown without leaking page content when MAINTENANCE_MODE is enabled", async () => {
		await withQuarantinedEnv({ MAINTENANCE_MODE: "true" }, async () => {
			const res = agentResponse(request("/about/", "text/markdown"), ROUTES);
			assert.ok(res);
			assert.equal(res.status, 503);
			const body = await res.text();
			assert.match(body, /^# Maintenance/mu);
			assert.doesNotMatch(body, /^# John Solly/mu);
		});
	});

	it("rewrites published blog and recipe routes to static .md siblings and preserves case-sensitive percent-decoding", () => {
		for (const path of [
			"/blog/",
			"/blog/Real-Post/",
			"/blog/Real-Post",
			"/recipes/chicken-posole/",
		]) {
			const res = agentResponse(request(path, "text/markdown"), ROUTES);
			assert.ok(res, path);
			assert.equal(
				res.headers.get("x-middleware-rewrite"),
				`${ORIGIN}${markdownSiblingPath(path)}`,
			);
			assert.match(res.headers.get("content-type") ?? "", /text\/markdown/u);
			assert.match(res.headers.get("vary") ?? "", /Accept/iu);
			assert.equal(
				agentResponse(request(path, "application/json"), ROUTES)?.status,
				406,
			);
			assert.equal(agentResponse(request(path, "text/html"), ROUTES), null);
		}

		for (const path of ["/blog/caf%C3%A9-au-lait/", "/blog/c%2B%2B-tips/"]) {
			const res = agentResponse(request(path, "text/markdown"), ROUTES);
			assert.ok(res, path);
			assert.equal(
				res.headers.get("x-middleware-rewrite"),
				`${ORIGIN}${path.slice(0, -1)}.md`,
			);
		}

		const directMd = agentResponse(
			request("/blog/Real-Post.md", "application/json"),
			ROUTES,
		);
		assert.ok(directMd);
		assert.equal(directMd.headers.get("x-middleware-next"), "1");
		assert.match(directMd.headers.get("content-type") ?? "", /text\/markdown/u);
		assert.equal(directMd.headers.get("link"), SEARCH_LINK);

		assert.equal(
			agentResponse(
				new Request(`${ORIGIN}/blog/Real-Post.md`, { method: "POST" }),
				ROUTES,
			),
			null,
		);
	});

	it("returns Markdown 404 with recovery links for unknown routes, wrong case, encoded separators, malformed escapes, and extensionless data misses", async () => {
		const paths = [
			"/no-such-page",
			"/blog/nope/",
			"/blog/real-post/",
			"/recipes/nope/",
			"/blog%2FReal-Post/",
			"/blog%5CReal-Post/",
			"/blog/%E0%A4%A/",
			"/recipes/data/nope/",
		];
		const bodies = await Promise.all(
			paths.map((path) => {
				const res = agentResponse(request(path, "text/markdown"), ROUTES);
				assert.ok(res, path);
				assert.equal(res.status, 404, path);
				assert.match(res.headers.get("content-type") ?? "", /text\/markdown/u);
				return res.text();
			}),
		);
		for (const [index, body] of bodies.entries()) {
			const label = paths[index] ?? String(index);
			assert.match(body, /^# Not found/mu, label);
			assert.match(body, /llms\.txt/u, label);
			assert.match(body, /sitemap-index\.xml/u, label);
		}
	});

	it("leaves API routes, /recipes/data/ files, asset namespaces, media, feeds, and site text files untouched", () => {
		for (const path of [
			"/api/recipe-browse",
			"/api/recipe-browse/",
			"/api/other.md",
		]) {
			for (const accept of ["application/json", "text/markdown"]) {
				assert.equal(agentResponse(request(path, accept), ROUTES), null, path);
			}
		}
		for (const accept of ["text/markdown", "text/html", "application/json"]) {
			assert.equal(
				agentResponse(
					request("/recipes/data/recipe-library.md", accept),
					ROUTES,
				),
				null,
				accept,
			);
		}
		for (const path of [
			"/_astro/example.md",
			"/images/example.md",
			"/scripts/example.md",
			"/favicons/example.md",
			"/blog/x.avif",
			"/recipes/media/chicken-posole-960.avif",
			"/blog/media/clip.mp4",
		]) {
			assert.equal(
				agentResponse(request(path, "application/json"), ROUTES),
				null,
				path,
			);
		}
		for (const path of [
			"/blog/rss.xml",
			"/blog/atom.xml",
			"/sitemap-index.xml",
			"/sitemap-0.xml",
			"/robots.txt",
			"/.well-known/security.txt",
			"/pgp-key.txt",
		]) {
			for (const accept of [
				"application/rss+xml",
				"application/atom+xml",
				"text/markdown",
			]) {
				assert.equal(
					agentResponse(request(path, accept), ROUTES),
					null,
					`${path} ${accept}`,
				);
			}
			assert.equal(shouldNegotiate(path, "GET"), false, path);
		}
	});
});

describe("Context7 Ask search discovery and public/llms.txt parity", () => {
	it("appends the Search section and search Link header on Markdown pages, 404s, and rewritten siblings", async () => {
		for (const [path, status] of [
			["/about/", 200],
			["/no-such-page", 404],
		] as const) {
			const res = agentResponse(
				new Request(`${ORIGIN}${path}`, {
					headers: { accept: "text/markdown" },
				}),
				ROUTES,
			);
			assert.ok(res);
			assert.equal(res.status, status);
			assert.equal(res.headers.get("link"), SEARCH_LINK);
			// biome-ignore lint/performance/noAwaitInLoops: checking two sequential responses
			const body = await res.text();
			assert.ok(
				body.endsWith(`\n\n${SEARCH_SECTION}`),
				`${path} ends with Search`,
			);
			assert.equal(
				body.split("This site has a search endpoint").length,
				2,
				`${path} offers the search endpoint exactly once`,
			);
		}

		for (const method of ["GET", "HEAD"]) {
			const res = agentResponse(
				new Request(`${ORIGIN}/recipes/chicken-posole/`, {
					method,
					headers: { accept: "text/markdown" },
				}),
				ROUTES,
			);
			assert.ok(res);
			assert.equal(
				res.headers.get("x-middleware-rewrite"),
				`${ORIGIN}/recipes/chicken-posole.md`,
				method,
			);
			assert.equal(res.headers.get("link"), SEARCH_LINK, method);
		}
	});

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
	it("keeps the strict same-origin meta policy outside Vercel Preview builds", () => {
		const expectedProduction = {
			directives: ["default-src 'self'"],
			styleDirective: { resources: ["'self'", "'unsafe-inline'"] },
		};
		for (const env of [undefined, "", "production", "development", "Preview"]) {
			assert.deepEqual(astroCsp(env), expectedProduction, `VERCEL_ENV=${env}`);
		}
	});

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

	it("widens only toolbar header directives on Preview deployments and enforces a single vercel.ts CSP rule", () => {
		for (const env of [undefined, "", "production", "development", "Preview"]) {
			assert.deepEqual(previewResponseHeaders(env, vercelConfig), {}, `${env}`);
		}

		assert.equal(
			previewResponseHeaders("preview", vercelConfig)[
				"Content-Security-Policy"
			],
			[
				"img-src 'self' data: https://vercel.live https://vercel.com blob:",
				"style-src 'self' 'unsafe-inline' https://vercel.live",
				"font-src 'self' https://vercel.live https://assets.vercel.com",
				"base-uri 'self'",
				"form-action 'self'",
				"object-src 'none'",
				"frame-ancestors 'self'",
				"upgrade-insecure-requests",
			].join("; "),
		);

		const rule = (source: string) => ({
			source,
			headers: [{ key: "Content-Security-Policy", value: "img-src 'self'" }],
		});
		assert.equal(
			siteHeaderPolicy({ headers: [rule("/(.*)")] }),
			"img-src 'self'",
		);
		for (const headers of [
			[],
			[rule("/blog/(.*)")],
			[rule("/(.*)"), rule("/(.*)")],
		]) {
			assert.throws(() => siteHeaderPolicy({ headers }), /exactly one/u);
		}
		assert.throws(() => siteHeaderPolicy({}), /exactly one/u);
	});
});

describe("Native recipe browse routing", () => {
	it("rewrites only explicit collection GET/HEAD submissions and overwrites any supplied path parameter", () => {
		for (const path of [
			"/recipes/",
			"/recipes/meals/",
			"/recipes/smoothies/",
		]) {
			for (const method of ["GET", "HEAD"]) {
				const result = recipeBrowseDestination(
					new Request(
						`https://example.test${path}?browse=1&q=fish&path=/secrets`,
						{ method },
					),
				);
				assert.equal(result?.pathname, "/api/recipe-browse/");
				assert.equal(result?.searchParams.get("path"), path);
				assert.equal(result?.searchParams.get("q"), "fish");
			}
		}
		for (const path of [
			"/recipes/meals/",
			"/recipes/meals/?browse=0",
			"/recipes/meals.md?browse=1",
			"/recipes/data/recipe-library.json?browse=1",
			"/recipes/fish/?browse=1",
			"/api/recipe-browse/?browse=1",
		]) {
			assert.equal(
				recipeBrowseDestination(new Request(`https://example.test${path}`)),
				null,
				path,
			);
		}
		assert.equal(
			recipeBrowseDestination(
				new Request("https://example.test/recipes/?browse=1", {
					method: "POST",
				}),
			),
			null,
		);
	});
});

describe("Vercel middleware matcher and Edge bundling constraints", () => {
	const matcher = readMiddlewareMatcher();

	it("matches pages, explicit Markdown, and extensionless misses while excluding API, data, and static resources", () => {
		for (const path of [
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
		]) {
			assert.equal(matcher.test(path), true, path);
		}

		for (const path of [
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
		]) {
			assert.equal(matcher.test(path), false, path);
		}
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
