import { glob, readFile } from "node:fs/promises";
import { parseFrontmatter } from "astro/markdown";
import type { Browser, Page } from "playwright";
import { parseDocument } from "yaml";
import { z } from "zod";
import {
	collectErrors,
	stubOffOrigin,
	waitForHydration,
} from "../helpers/browser.ts";
import type { VercelSite } from "../helpers/deployment.ts";
import { DESKTOP, it as suiteIt } from "../helpers/fixtures.ts";

// Black-box browser helpers for the blog suite: opening the blog listing and
// search pages, waiting on their load-more and result states, and reading
// their cards.

const RESULT_COUNT = /^\d+ results?$/u;
// biome-ignore lint/security/noSecrets: CSS selector, not credential material.
const ROBOTS_META = 'meta[name="robots"]';

export async function openBrowsePage(
	browser: Browser,
	site: VercelSite,
	{
		viewport = DESKTOP,
		javaScriptEnabled = true,
		installClock = false,
	}: {
		viewport?: { width: number; height: number };
		javaScriptEnabled?: boolean;
		installClock?: boolean;
	} = {},
) {
	const context = await browser.newContext({ viewport, javaScriptEnabled });
	try {
		await stubOffOrigin(context, site.origin);
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
		page.setDefaultTimeout(5000);
		if (installClock) await page.clock.install();
		return { context, page, errors };
	} catch (error) {
		await context.close();
		throw error;
	}
}

export async function navigate(site: VercelSite, page: Page, path = "/blog/") {
	await page.goto(`${site.origin}${path}`, { waitUntil: "domcontentloaded" });
	await waitForHydration(page);
}

export async function countIs(page: Page, count: number) {
	await page.waitForFunction(
		(expected) => document.querySelectorAll(".post-card").length === expected,
		count,
	);
}

// Let the real observer deliver the previous scroll before issuing another
// input. A rendered batch alone does not mean its async observer callback ended.
export async function loadMoreVisibility(page: Page, intersecting: boolean) {
	const observerHandle = await page
		.locator(".load-more")
		.evaluateHandle((node, expected) => {
			const state: {
				complete: boolean;
				observer: IntersectionObserver | null;
			} = { complete: false, observer: null };
			const observer = new IntersectionObserver((entries) => {
				if (entries.some((entry) => entry.isIntersecting === expected)) {
					state.complete = true;
					observer.disconnect();
				}
			});
			state.observer = observer;
			observer.observe(node);
			return state;
		}, intersecting);
	try {
		await page.waitForFunction((value) => value.complete, observerHandle);
	} finally {
		await observerHandle.evaluate((value) => value.observer?.disconnect());
		await observerHandle.dispose();
	}
}

export async function appendByScrolling(page: Page, count: number) {
	await page.locator(".load-more").scrollIntoViewIfNeeded();
	await loadMoreVisibility(page, false);
	await countIs(page, count);
}

/** Waits until keyboard focus is on the card link at `card`. */
export async function focusedOn(page: Page, card: number) {
	await page.waitForFunction(
		(index) =>
			document.activeElement ===
			document.querySelectorAll(".post-card-link")[index],
		card,
	);
}

export function cardHrefs(page: Page): Promise<string[]> {
	return page
		.locator(".post-card-link")
		.evaluateAll((links) =>
			links.map((link) => link.getAttribute("href") ?? ""),
		);
}

export function loadMore(page: Page) {
	return page.getByRole("link", { name: "Load more posts", exact: true });
}

export function categoryLinks(page: Page): Promise<(string | null)[]> {
	return page
		.locator(".post-card .post-meta a")
		.evaluateAll((links) => links.map((link) => link.getAttribute("href")));
}

export function searchHeading(page: Page) {
	return page.getByRole("heading", { level: 1 }).textContent();
}

export function countLine(count: number) {
	return `${count} ${count === 1 ? "result" : "results"}`;
}

export async function searchResults(page: Page) {
	const status = page.getByRole("status");
	await status.getByText(RESULT_COUNT).waitFor();
	return {
		count: (await status.textContent())?.trim() ?? "",
		hrefs: await cardHrefs(page),
		titles: (await page.locator(".post-card-link").allTextContents()).map(
			(title) => title.trim(),
		),
		cardsInStatus: await status.locator(".post-card").count(),
	};
}

/**
 * What a search for `term` lists, read against the posts' own frontmatter:
 * the count line, the titles of the leading results (as many as the
 * published posts titled with the term, which the title boost ranks first),
 * any listed post that is not published, and any card inside the status line.
 */
export function listing(
	published: readonly Post[],
	term: RegExp,
	found: Awaited<ReturnType<typeof searchResults>>,
) {
	const publishedHrefs = new Set(published.map(({ slug }) => `/blog/${slug}/`));
	const titled = published.filter(({ title }) => term.test(title)).length;
	return {
		count: found.count,
		leading: found.titles.slice(0, titled).toSorted(),
		unpublished: found.hrefs.filter((href) => !publishedHrefs.has(href)),
		cardsInStatus: found.cardsInStatus,
	};
}

/** The listing a search for `term` must give, from the posts' frontmatter alone. */
export function expectedListing(
	published: readonly Post[],
	term: RegExp,
	found: Awaited<ReturnType<typeof searchResults>>,
) {
	return {
		count: countLine(found.hrefs.length),
		leading: published
			.filter(({ title }) => term.test(title))
			.map(({ title }) => title)
			.toSorted(),
		unpublished: [],
		cardsInStatus: 0,
	};
}

/** The open page's robots meta content, or null when it has none. */
export function robotsMeta(page: Page): Promise<string | null> {
	return page.locator(ROBOTS_META).getAttribute("content");
}

const POSTS = new URL("../../src/content/blog/posts/", import.meta.url);

// A post's frontmatter as the post files write it, read on its own terms
// rather than through the site's post schema.
const frontmatterSchema = z.object({
	slug: z.string(),
	category: z.string(),
	// The collection schema defaults draft to true: only draft: false publishes.
	draft: z.boolean().optional(),
	title: z.string(),
});

/** A published post as its file states it, so a test can hold the built pages to it. */
type Post = Omit<z.infer<typeof frontmatterSchema>, "draft">;

/** `file`'s frontmatter, drafts included. */
async function readFrontmatter(file: string) {
	const { rawFrontmatter } = parseFrontmatter(
		await readFile(new URL(file, POSTS), "utf8"),
	);
	const document = parseDocument(rawFrontmatter, { schema: "core" });
	const [error] = document.errors;
	if (error) throw new Error(`${file}: ${error.message}`, { cause: error });
	const parsed = frontmatterSchema.safeParse(document.toJS());
	if (!parsed.success) {
		throw new Error(`${file}: ${z.prettifyError(parsed.error)}`, {
			cause: parsed.error,
		});
	}
	return parsed.data;
}

/** The published posts, read from source rather than the build. */
async function publishedPosts(): Promise<readonly Post[]> {
	const files = await Array.fromAsync(glob("*.md", { cwd: POSTS }));
	const posts = await Promise.all(files.map(readFrontmatter));
	return posts.filter(({ draft }) => draft === false);
}

/** Blog scenarios that read the published post source once per file. */
export const it = suiteIt.extend(
	"published",
	{ scope: "file" },
	// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; the posts have none.
	async ({}) => publishedPosts(),
);
