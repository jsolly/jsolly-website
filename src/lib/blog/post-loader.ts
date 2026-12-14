import { glob, readFile } from "node:fs/promises";
import { basename, dirname, join, matchesGlob, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Loader, LoaderContext } from "astro/loaders";
import { parseFrontmatter } from "astro/markdown";
import { parseDocument } from "yaml";
import { POST_FILES, POSTS_DIR } from "./constants.js";
import { postSchema } from "./schemas.js";
import { postHref } from "./urls.js";

/** A post file as read from disk: its path and its text. */
interface PostSource {
	readonly file: string;
	readonly source: string;
}

/** A post file split into its frontmatter mapping and its Markdown body. */
interface ParsedPost {
	readonly data: Readonly<Record<string, unknown>>;
	readonly body: string;
}

const lastmodSchema = postSchema.pick({ slug: true, updated: true });

// PagesCMS writes YAML 1.2 strings, including unquoted ISO timestamps. The
// core schema keeps them strings, so the collection schema sees the exact
// source text and rejects a timestamp without an offset. The body is trimmed,
// as Astro stores the body of its own Markdown entries.
function parsePost(source: string): ParsedPost {
	const { rawFrontmatter, content } = parseFrontmatter(source);
	const document = parseDocument(rawFrontmatter, { schema: "core" });
	const [error] = document.errors;
	if (error) throw error;
	const metadata: unknown = document.toJS();
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
		throw new Error("Post frontmatter must be a YAML mapping");
	}
	return { data: { ...metadata }, body: content.trim() };
}

// parsePost, with a failure naming the post's file.
function readPost({ file, source }: PostSource): ParsedPost {
	try {
		return parsePost(source);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		throw new Error(`Invalid post ${file}: ${error.message}`, { cause: error });
	}
}

/**
 * The posts collection's loader, on Astro's public loader API alone: each
 * post file is read once, split by parsePost, validated against the
 * collection schema by `parseData` and rendered by `renderMarkdown`. Under
 * `astro dev`, editing, adding or deleting a post file updates its entry.
 */
export function postLoader(): Loader {
	return {
		name: "pagescms-posts",
		async load(context) {
			const dir = fileURLToPath(new URL(POSTS_DIR, context.config.root));
			const posts = await readPostSources(dir);
			context.store.clear();
			await Promise.all(posts.map((post) => storePost(context, dir, post)));
			watchPosts(context, dir);
		},
	};
}

async function storePost(
	{ config, store, parseData, renderMarkdown, generateDigest }: LoaderContext,
	dir: string,
	post: PostSource,
): Promise<void> {
	const { data, body } = readPost(post);
	const id = relative(dir, post.file);
	const [parsed, rendered] = await Promise.all([
		parseData({ id, data, filePath: post.file }),
		renderMarkdown(post.source, { fileURL: pathToFileURL(post.file) }),
	]);
	store.set({
		id,
		data: parsed,
		body,
		filePath: relative(fileURLToPath(config.root), post.file),
		digest: generateDigest(post.source),
		rendered,
		assetImports: rendered.metadata?.imagePaths ?? [],
	});
}

// Under `astro dev`, keeps each post file's entry in step with the file. A
// file that fails to reload is reported and keeps its last good entry, as
// Astro's own glob loader does.
function watchPosts(context: LoaderContext, dir: string): void {
	const { watcher, logger, store } = context;
	if (!watcher) return;
	const isPost = (path: string) =>
		dirname(path) === dir && matchesGlob(basename(path), POST_FILES);
	const reload = (file: string) => {
		if (!isPost(file)) return;
		const name = relative(dir, file);
		void readPostSource(file)
			.then((post) => storePost(context, dir, post))
			.then(
				() => logger.info(`Reloaded ${name}`),
				(error: unknown) =>
					logger.error(
						`Failed to reload ${name}: ${error instanceof Error ? error.message : String(error)}`,
					),
			);
	};
	watcher.add(dir);
	watcher.on("add", reload);
	watcher.on("change", reload);
	watcher.on("unlink", (file) => {
		if (isPost(file)) store.delete(relative(dir, file));
	});
}

async function readPostSource(file: string): Promise<PostSource> {
	return { file, source: await readFile(file, "utf8") };
}

// Every post file under `dir`, in file-name order.
async function readPostSources(dir: string): Promise<PostSource[]> {
	const names = await Array.fromAsync(glob(POST_FILES, { cwd: dir }));
	return Promise.all(
		names.toSorted().map((name) => readPostSource(join(dir, name))),
	);
}

/**
 * Each post's page path mapped to its `updated` time as an ISO string: the
 * sitemap's lastmod. Throws on a post without a valid slug and updated time
 * ("Invalid post <file>: <field>: <problem>") and on two files with one slug,
 * naming both.
 */
function postLastmodsFrom(
	posts: readonly PostSource[],
): ReadonlyMap<string, string> {
	const files = new Map<string, string>();
	const lastmods = new Map<string, string>();
	for (const post of posts) {
		const result = lastmodSchema.safeParse(readPost(post).data);
		if (!result.success) {
			const problems = result.error.issues.map(
				(issue) => `${issue.path.join(".")}: ${issue.message}`,
			);
			throw new Error(`Invalid post ${post.file}: ${problems.join("; ")}`);
		}
		const { slug, updated } = result.data;
		const other = files.get(slug);
		if (other !== undefined) {
			throw new Error(`Duplicate post slug ${slug}: ${other} and ${post.file}`);
		}
		files.set(slug, post.file);
		lastmods.set(postHref(slug), updated.toISOString());
	}
	return lastmods;
}

/**
 * Each post file under `root` with its frontmatter, not yet validated: the
 * source the build checks compare the built site against. Throws when there
 * is no post file.
 */
export async function postFrontmatter(
	root: string,
): Promise<readonly { readonly file: string; readonly data: unknown }[]> {
	const dir = join(root, POSTS_DIR);
	const posts = await readPostSources(dir);
	if (posts.length === 0) throw new Error(`No posts in ${dir}`);
	return posts.map((post) => ({ file: post.file, data: readPost(post).data }));
}

/**
 * postLastmodsFrom over the post files under `root`, the files the collection
 * loader reads. astro.config.ts calls it at config load, before the content
 * layer would name a bad file. Throws when there is no post file, so a wrong
 * root cannot quietly drop every lastmod.
 */
export async function postLastmods(
	root: string,
): Promise<ReadonlyMap<string, string>> {
	const dir = join(root, POSTS_DIR);
	const posts = await readPostSources(dir);
	if (posts.length === 0) throw new Error(`No posts in ${dir}`);
	return postLastmodsFrom(posts);
}
