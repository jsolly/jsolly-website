// Readers for a built dist/ (the real one or a temp copy's) and the source
// posts the built pages are held to. No browser: the built and integration
// suites both read through these.
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseFrontmatter } from "astro/markdown";
import { globby } from "globby";
import { JSDOM } from "jsdom";
import { parseDocument } from "yaml";
import { z } from "zod";
import { isMissingFile } from "../../src/lib/node-ports.ts";
import {
	attribute,
	elementsUnder,
	isHtmlElement,
	parseHtml,
} from "./html-tree.ts";

/** The repository checkout these suites run in. */
export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
/** The repository's built site, as `npm run build` writes it. */
export const DIST = join(ROOT, "dist");
const POSTS = new URL("../../src/content/blog/posts/", import.meta.url);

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
const NOTEBOOK_RENDERS = "notebooks/**/*.html";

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
async function allPosts(): Promise<readonly Post[]> {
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
