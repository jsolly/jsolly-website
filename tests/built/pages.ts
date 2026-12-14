// Shared readers, a static server and browser helpers for tests over a built
// dist/ (the real one or a temp copy's).
import { randomBytes } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { next, rewrite } from "@vercel/edge";
import { parseFrontmatter } from "astro/markdown";
import { globby } from "globby";
import { JSDOM } from "jsdom";
import type { BrowserContext, Page } from "playwright";
import { parseDocument } from "yaml";
import { z } from "zod";
import { fileDeployment } from "../../src/components/recipes/recipe-browse-deployment.server.ts";
import { BROWSE_FRAGMENTS_DIR } from "../../src/components/recipes/recipe-browse-fragments.ts";
import { createBrowseHandler } from "../../src/components/recipes/recipe-browse-handler.ts";
import { ERROR_REPORT_ORIGIN } from "../../src/lib/error-categories.ts";
import { isMissingFile } from "../../src/lib/node-ports.ts";
import { recipeBrowseDestination } from "../../src/lib/recipe-browse-route.ts";
import { serveVercelSite, type VercelSite } from "../support/vercel-site.ts";
import {
	attribute,
	elementsUnder,
	isHtmlElement,
	parseHtml,
} from "./html-tree.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
/** The repository's built site, as `npm run build` writes it. */
export const DIST = join(ROOT, "dist");
const POSTS = new URL("../../src/content/blog/posts/", import.meta.url);
const CATEGORIES = new URL(
	"../../src/content/blog/categories/",
	import.meta.url,
);
const EVERY_PATH = /^/u;
// Blog posts can embed third-party frames; browser tests answer every
// off-origin request with these stand-ins so tests never touch the network.
const OFF_ORIGIN_IMAGE =
	'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" />';
const OFF_ORIGIN_DOCUMENT = "<!doctype html><title>stand-in</title>";
const BLOCKED_WORKER = "Service Worker registration blocked by Playwright";
const CLIENT_ERROR_ENDPOINT = "/api/client-error/";

/** One built HTML page: its path relative to the site root, and its markup. */
export interface BuiltPage {
	readonly file: string;
	readonly html: string;
}

/**
 * Whether `path` exists. Only a missing entry reads as false: any other
 * failure (a permission error, a file where a directory belongs) throws.
 */
export async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch (error) {
		if (isMissingFile(error)) return false;
		throw error;
	}
}

// The generated module's shape, as src/generated/route-manifest.d.ts declares it.
const routeManifestSchema = z.object({
	routes: z.array(z.string()),
	markdownRoutes: z.array(z.tuple([z.string(), z.string()])),
});

/** The lists src/generated/route-manifest.js exports. */
export type RouteManifest = z.infer<typeof routeManifestSchema>;

/**
 * The route manifest the last build of the project at `root` (this checkout,
 * or a temp copy's directory) wrote: the lists middleware.ts ships.
 */
export async function routeManifest(root = ROOT): Promise<RouteManifest> {
	const manifest = pathToFileURL(join(root, "src/generated/route-manifest.js"));
	const loaded: unknown = await import(manifest.href);
	const parsed = routeManifestSchema.safeParse(loaded);
	if (!parsed.success) {
		throw new Error(`${manifest.href}: ${z.prettifyError(parsed.error)}`, {
			cause: parsed.error,
		});
	}
	return parsed.data;
}

/**
 * Every file under `root` (dotfiles included), as a Set of root-relative
 * paths. Membership is exact-case, as on Vercel, where a case-insensitive
 * disk (macOS) would let a wrong-case access() succeed.
 */
export async function distFiles(root = DIST): Promise<Set<string>> {
	return new Set(await globby("**/*", { cwd: root, dot: true }));
}

/**
 * The root-relative file a static host serves for a URL `pathname`: a path
 * ending in / is its index.html, anything else the file itself. Each segment
 * is percent-decoded, as the host decodes the request path, so a malformed
 * escape throws a URIError.
 */
export function distFileFor(pathname: string): string {
	const path = pathname.split("/").map(decodeURIComponent).join("/").slice(1);
	return path === "" || path.endsWith("/") ? `${path}index.html` : path;
}

/**
 * Static notebook renders copied from public/notebooks/: framed by blog posts
 * but not site pages, so they carry none of the shell the page suites check.
 */
export const NOTEBOOK_RENDERS = "notebooks/**/*.html";

/** Every built HTML page under `root` but the notebook renders, by file. */
export async function readBuiltPages(
	root = DIST,
): Promise<readonly BuiltPage[]> {
	const files = await globby("**/*.html", {
		cwd: root,
		ignore: [NOTEBOOK_RENDERS],
	});
	return Promise.all(
		files
			.toSorted((a, b) => a.localeCompare(b, "en"))
			.map(async (file) => ({
				file,
				html: await readFile(join(root, file), "utf8"),
			})),
	);
}

/**
 * Reads the built page at `path` (a directory such as "blog/all-posts" or
 * "/blog/<slug>/", served as its index.html) under `root` with `read`, which
 * gets a live DOM document. The window closes once `read` returns, so `read`
 * returns plain values, never nodes or promises.
 */
export async function readBuilt<T>(
	path: string,
	read: (document: Document) => T,
	root = DIST,
): Promise<T> {
	const dom = new JSDOM(await readFile(join(root, path, "index.html"), "utf8"));
	try {
		return read(dom.window.document);
	} finally {
		dom.window.close();
	}
}

/**
 * The robots meta content of the built page at `path` (as readBuilt takes
 * it), or null when the page has none. An inert template's meta is not the
 * page's.
 */
export async function robotsMeta(
	path: string,
	root = DIST,
): Promise<string | null> {
	const document = parseHtml(
		await readFile(join(root, path, "index.html"), "utf8"),
	);
	for (const element of elementsUnder(document)) {
		if (
			element.tagName === "meta" &&
			isHtmlElement(element) &&
			attribute(element, "name") === "robots"
		) {
			return attribute(element, "content") ?? "";
		}
	}
	return null;
}

/**
 * The one middleware.ts decision these suites need from a static host: a
 * native recipe browse submission rewrites to the browse function.
 */
function browseRewrite(request: Request): Response {
	const destination = recipeBrowseDestination(request);
	return destination === null ? next() : rewrite(destination);
}

/**
 * Serves `root` on a free local port the way a static host does, through the
 * shared Vercel site (tests/support/vercel-site.ts) with only the native
 * browse rewrite and function: a path ending in / answers with its
 * index.html, anything missing with a plain 404. `headers` go on every
 * response, as vercel.ts's do. The browse function reads `root` and the
 * card fragments the build wrote beside the repository's dist/, outside
 * maintenance.
 */
export function serveStatic(
	root = DIST,
	headers: Readonly<Record<string, string>> = {},
): Promise<VercelSite> {
	return serveVercelSite({
		root,
		routes: [{ regex: EVERY_PATH, status: undefined, headers, continue: true }],
		middleware: { handler: browseRewrite },
		functions: {
			"/api/recipe-browse/": createBrowseHandler({
				deployment: fileDeployment({
					dist: root,
					fragments: join(ROOT, BROWSE_FRAGMENTS_DIR),
				}),
				maintenance: false,
				newSeed: () => randomBytes(8).toString("hex"),
				log: console,
			}),
		},
	});
}

export interface CollectErrorsOptions {
	/** Also collect console warnings, for a scenario that must be warning-free. */
	readonly warnings?: boolean;
	/** Skip Playwright's notice that it blocked a service worker registration. */
	readonly ignoreBlockedSw?: boolean;
}

/**
 * Collects the page's console errors and uncaught page errors as they
 * happen, into the returned list.
 */
export function collectErrors(
	page: Page,
	{ warnings = false, ignoreBlockedSw = false }: CollectErrorsOptions = {},
): string[] {
	const errors: string[] = [];
	page.on("console", (message) => {
		const text = message.text();
		if (ignoreBlockedSw && text.includes(BLOCKED_WORKER)) return;
		if (
			message.type() === "error" ||
			(warnings && message.type() === "warning")
		) {
			errors.push(text);
		}
	});
	page.on("pageerror", (error) => errors.push(String(error)));
	return errors;
}

/** Waits until every Astro island on the page has finished hydrating. */
export async function waitForHydration(page: Page): Promise<void> {
	await page.waitForFunction(
		() => !document.querySelector("astro-island[ssr]"),
	);
}

/**
 * Fulfills every request a Playwright `context` makes outside `origin` with a
 * stand-in (an empty HTML document for frames, an image otherwise), so a test
 * never waits on (or fails with) a remote host. Resolves to the Set of hosts
 * requested so far, which grows as the context makes requests.
 */
export async function stubOffOrigin(
	context: BrowserContext,
	origin: string,
): Promise<ReadonlySet<string>> {
	const hosts = new Set<string>();
	await context.route(
		(url) => url.origin !== origin,
		(route) => {
			const request = route.request();
			hosts.add(new URL(request.url()).host);
			return route.fulfill(
				request.resourceType() === "document"
					? { contentType: "text/html", body: OFF_ORIGIN_DOCUMENT }
					: { contentType: "image/svg+xml", body: OFF_ORIGIN_IMAGE },
			);
		},
	);
	return hosts;
}

/**
 * Serves `site` to `context` at the production origin, the only one whose
 * pages send client error reports, so a test sees what production would hear.
 * Each POST to the client error endpoint is answered 204 and its JSON body
 * kept, in order, in the returned list; Vercel's own scripts (Speed Insights,
 * which loads only there) get an empty script; every other path is answered
 * from `site`. Every other host gets stubOffOrigin's stand-ins.
 */
export async function servedAsProduction(
	context: BrowserContext,
	site: VercelSite,
): Promise<readonly unknown[]> {
	const reports: unknown[] = [];
	await stubOffOrigin(context, ERROR_REPORT_ORIGIN);
	await context.route(
		(url) => url.origin === ERROR_REPORT_ORIGIN,
		async (route) => {
			const request = route.request();
			const { pathname, search } = new URL(request.url());
			if (pathname === CLIENT_ERROR_ENDPOINT && request.method() === "POST") {
				reports.push(request.postDataJSON());
				return route.fulfill({ status: 204 });
			}
			if (pathname.startsWith("/_vercel/")) {
				return route.fulfill({ contentType: "text/javascript", body: "" });
			}
			const response = await route.fetch({
				url: `${site.origin}${pathname}${search}`,
			});
			return route.fulfill({ response });
		},
	);
	return reports;
}

// The core YAML schema keeps a timestamp as its source text; it must name a
// real instant.
const timestamp = z
	.string()
	.transform((text) => new Date(text))
	.refine((date) => !Number.isNaN(date.getTime()), "invalid timestamp");

// A post's frontmatter as the post files write it, read on its own terms
// rather than through the site's post schema.
const frontmatterSchema = z.object({
	slug: z.string(),
	category: z.string(),
	// The collection schema defaults draft to true: only draft: false publishes.
	draft: z.boolean().optional(),
	related: z.array(z.string()).default([]),
	title: z.string(),
	description: z.string(),
	feedAuthor: z.string().default("John_Solly"),
	imageAttribution: z.string().default(""),
	published: timestamp,
	updated: timestamp,
});

/** A post as its file states it, so a test can hold the built pages to it. */
export interface Post {
	readonly slug: string;
	readonly category: string;
	readonly published: boolean;
	readonly related: readonly string[];
	readonly title: string;
	readonly description: string;
	readonly feedAuthor: string;
	readonly imageAttribution: string;
	readonly publishedAt: Date;
	readonly updatedAt: Date;
	/** The Markdown after the frontmatter. */
	readonly body: string;
}

function readPost(file: string, source: string): Post {
	const { rawFrontmatter, content } = parseFrontmatter(source);
	const document = parseDocument(rawFrontmatter, { schema: "core" });
	const [error] = document.errors;
	if (error) throw new Error(`${file}: ${error.message}`, { cause: error });
	const parsed = frontmatterSchema.safeParse(document.toJS());
	if (!parsed.success) {
		throw new Error(`${file}: ${z.prettifyError(parsed.error)}`, {
			cause: parsed.error,
		});
	}
	const { draft, published, updated, ...fields } = parsed.data;
	return {
		...fields,
		published: draft === false,
		publishedAt: published,
		updatedAt: updated,
		body: content,
	};
}

/** Every post file, drafts included, read from source rather than the build. */
export async function allPosts(): Promise<readonly Post[]> {
	const files = await globby("*.md", { cwd: POSTS });
	return Promise.all(
		files.map(async (file) =>
			readPost(file, await readFile(new URL(file, POSTS), "utf8")),
		),
	);
}

/** The published posts, as allPosts() entries. */
export async function publishedPosts(): Promise<readonly Post[]> {
	return (await allPosts()).filter((post) => post.published);
}

const categorySchema = z.object({ slug: z.string() });

/** Every category slug, read from the category files. */
export async function categorySlugs(): Promise<readonly string[]> {
	const files = await globby("*.json", { cwd: CATEGORIES });
	return Promise.all(
		files.map(
			async (file) =>
				categorySchema.parse(
					JSON.parse(await readFile(new URL(file, CATEGORIES), "utf8")),
				).slug,
		),
	);
}
