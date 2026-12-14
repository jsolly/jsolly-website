// biome-ignore-all lint/suspicious/noMisplacedAssertion: The production smoke runner executes this scenario's assertions.
import assert from "node:assert/strict";
import { parseFrontmatter } from "astro/markdown";
import type { BrowserContext, Locator, Page } from "playwright";
import { z } from "zod";
import { FEEDS as BLOG_FEEDS } from "../src/lib/blog/constants.ts";
import { FORWARDING_PROBE } from "../src/lib/error-categories.ts";
import type { Deadline } from "../src/lib/ports.ts";
import { isReleaseId } from "../src/lib/release-id.ts";
import type {
	CancellationHooks,
	SmokeContext,
	SmokeScenario,
	VerifyHttp,
	WorkerEvidence,
} from "./production-smoke.ts";

// The production smoke, read-only (GET only) at a phone width, run by
// monitoring/production-smoke.ts in a context that blocks service workers:
// 1. the portfolio's mobile menu to About and Contact;
// 2. Markdown negotiation on /about/;
// 3. the mobile menu's Blog link, and the first post on /blog/;
// 4. the blog's GET search for that post's title, which must list it;
// 5. the RSS and Atom feeds with their XML Content-Types;
// 6. the post asked for as Markdown answers Markdown with Vary: Accept (J11);
// 7. the mobile menu's Recipes link, and the /recipes/ library hydrating.
// A separate fresh context verifies worker control, opened-only saving and offline reopening.
// Outside the browser scenario, verifyClientErrorForwarding posts one info-level
// forwarding probe to /api/client-error/ (the workflow's only non-GET request).

/** The site the Production smoke workflow verifies. */
export const PRODUCTION_ORIGIN = "https://www.jsolly.com";

const SERVICE_WORKER = {
	page: "/recipes/",
	scope: "/recipes/",
	script: "/recipes/service-worker.js",
} as const;
const CONTACT_HEADING = /Contact/iu;
const MARKDOWN_TYPE = /text\/markdown/u;
const ABOUT_HEADING = /^# John Solly/mu;
const POST_PATH = /^\/blog\/[^/]+\/$/u;
const RESULT_COUNT = /^\d+ results?$/u;
const FEEDS = [
	[BLOG_FEEDS.rss.path, BLOG_FEEDS.rss.type, "<rss"],
	[BLOG_FEEDS.atom.path, BLOG_FEEDS.atom.type, "<feed"],
] as const;
const SAVED_REPLY_MS = 10_000;
const SAVE_MS = 60_000;
const PROBE_MS = 15_000;

// The service worker's answer to LIST_SAVED_RECIPES.
const savedRecipesReply = z.union([
	z.object({ error: z.string() }),
	z.object({ recipes: z.array(z.object({ id: z.string() })) }),
]);
const releaseFile = z.object({ sha: z.string() });
const postFrontmatter = z.object({ title: z.string() });

// Whether a Vary header names Accept itself (not Accept-Encoding).
const variesOnAccept = (vary: string | null) =>
	(vary ?? "")
		.split(",")
		.some((token) => token.trim().toLowerCase() === "accept");

/** `locator`'s text, which must exist. */
async function textOf(locator: Locator): Promise<string> {
	const text = await locator.textContent();
	if (text === null) throw new Error(`${locator} has no text`);
	return text;
}

/** `locator`'s `name` attribute, which must be set. */
async function attributeOf(locator: Locator, name: string): Promise<string> {
	const value = await locator.getAttribute(name);
	if (value === null) throw new Error(`${locator} has no ${name}`);
	return value;
}

// Card links navigate to the recipe page, which cancels anything still
// loading. Scrolling first and waiting two frames lets any batch the scroll
// asks for start before the runner marks in-flight summaries; the rendered
// card images must finish, since image loads are never marked. The results
// region's aria-busy is no idle signal: background pagination can keep a
// healthy library busy throughout (the built smoke fixture holds every batch).
async function settleBeforeCardClick(page: Page, card: Locator) {
	await card.scrollIntoViewIfNeeded();
	await page.evaluate(
		() =>
			new Promise((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(resolve)),
			),
	);
	await page.waitForFunction(() =>
		[...document.querySelectorAll(".recipe-card img[src]")].every(
			(image) => image instanceof HTMLImageElement && image.complete,
		),
	);
}

/** The ids of the recipes the controlling service worker has saved. */
async function savedIds(page: Page): Promise<string[]> {
	const reply = savedRecipesReply.parse(
		await page.evaluate(
			(timeoutMs) =>
				new Promise<unknown>((resolve, reject) => {
					const worker = navigator.serviceWorker.controller;
					if (worker === null) {
						reject(new Error("No service worker controls the page"));
						return;
					}
					const channel = new MessageChannel();
					const timer = setTimeout(() => {
						channel.port1.close();
						reject(new Error("Saved recipe registry did not respond"));
					}, timeoutMs);
					channel.port1.onmessage = ({ data }) => {
						clearTimeout(timer);
						channel.port1.close();
						resolve(data);
					};
					worker.postMessage({ type: "LIST_SAVED_RECIPES" }, [channel.port2]);
				}),
			SAVED_REPLY_MS,
		),
	);
	if ("error" in reply) throw new Error(reply.error);
	return reply.recipes.map((recipe) => recipe.id);
}

/**
 * Fresh worker context: summaries do not save cooking documents; opening one
 * does, and it reopens offline from the saved list. `beforeOpen` and
 * `beforeOffline` let the runner mark summary requests that the card
 * navigation or the offline switch cancels.
 */
async function verifyRecipeWorker(
	page: Page,
	{ beforeOpen, beforeOffline }: CancellationHooks,
): Promise<WorkerEvidence> {
	await page.locator('.meal-library[data-hydrated="true"]').waitFor();
	assert.deepEqual(
		await savedIds(page),
		[],
		"browsing summaries saves no full recipes",
	);
	const card = page.locator(".recipe-card .title-button").first();
	const id = await attributeOf(card, "data-recipe-id");
	const recipePage = (url: URL) => url.pathname === `/recipes/${id}/`;
	await settleBeforeCardClick(page, card);
	beforeOpen();
	await card.click();
	await page.waitForURL(recipePage);
	await page.locator(".recipe-detail").waitFor();
	await page
		.getByText("Available offline", { exact: true })
		.waitFor({ timeout: SAVE_MS });
	assert.deepEqual(
		await savedIds(page),
		[id],
		"only the opened recipe is saved",
	);
	beforeOffline();
	await page.context().setOffline(true);
	try {
		await page.goto(new URL("/recipes/saved/", page.url()).href, {
			waitUntil: "domcontentloaded",
		});
		const savedCard = page.locator(`.recipe-card [data-recipe-id="${id}"]`);
		await savedCard.waitFor();
		await settleBeforeCardClick(page, savedCard);
		await savedCard.click();
		await page.waitForURL(recipePage);
		await page.locator(".recipe-detail").waitFor();
	} finally {
		await page.context().setOffline(false);
	}
	return { savedRecipe: id, savedCount: 1, reopenedOffline: true };
}

/** The production scenario against `origin`: the canonical site, or a local deployment of the same build. */
export function productionScenario(origin: string): SmokeScenario {
	// Leaves the current page with `action` (a click or a goto). The runner
	// fails on any same-origin request the browser aborts, other than a
	// background fetch the navigation cancels, and images or the blog search
	// index can still be loading after the load event, so the page settles
	// first.
	async function leave(page: Page, action: () => Promise<unknown>) {
		await page.waitForLoadState("networkidle");
		await action();
	}

	// Opens the portfolio's mobile menu, follows its link named `name` and
	// waits for `path`.
	async function followMobileLink(page: Page, name: string, path: string) {
		await leave(page, async () => {
			await page.getByRole("button", { name: "Toggle mobile menu" }).click();
			await page
				.getByRole("navigation", { name: "Mobile navigation" })
				.getByRole("link", { name, exact: true })
				.click();
		});
		await page.waitForURL(`${origin}${path}`);
	}

	// GETs `path` the way an agent asks for Markdown.
	async function askForMarkdown(context: BrowserContext, path: string) {
		const response = await context.request.get(`${origin}${path}`, {
			headers: { accept: "text/markdown" },
		});
		const headers = new Headers(
			response.headersArray().map(({ name, value }) => [name, value]),
		);
		return {
			status: response.status(),
			type: headers.get("content-type") ?? "",
			variesOnAccept: variesOnAccept(headers.get("vary")),
			body: await response.text(),
		};
	}

	async function verifyRelease(verifyHttp: VerifyHttp, releaseSha: string) {
		assert.ok(
			isReleaseId(releaseSha),
			`Smoke requires a full release SHA, got ${JSON.stringify(releaseSha)}`,
		);
		const response = await verifyHttp(`${origin}/release.json`);
		assert.equal(
			releaseFile.parse(await response.json()).sha,
			releaseSha,
			"Canonical site must serve the intended release",
		);
	}

	async function browsePortfolio(page: Page, verifyHttp: VerifyHttp) {
		await page
			.getByRole("heading", { name: "Hi, I'm John Solly.", exact: true })
			.waitFor();
		await page.setViewportSize({ width: 390, height: 844 });
		const toggle = page.getByRole("button", { name: "Toggle mobile menu" });
		const menu = page.getByRole("navigation", { name: "Mobile navigation" });
		await toggle.waitFor();
		assert.equal(
			await toggle.getAttribute("aria-expanded"),
			"false",
			"mobile menu starts closed",
		);
		await toggle.click();
		await menu.waitFor({ state: "visible" });
		assert.equal(
			await toggle.getAttribute("aria-expanded"),
			"true",
			"mobile menu announces expansion",
		);
		await leave(page, () =>
			menu.getByRole("link", { name: "About John Solly", exact: true }).click(),
		);
		await page.waitForURL(`${origin}/about/`);
		await page
			.getByRole("heading", { name: "John Solly", exact: true })
			.waitFor();
		await verifyHttp(page.url());
		await followMobileLink(page, "Contact John Solly", "/contact/");
		assert.match(
			await textOf(page.locator("h1")),
			CONTACT_HEADING,
			"contact page renders after mobile navigation",
		);
		await verifyHttp(page.url());
	}

	async function checkMarkdownNegotiation(context: BrowserContext) {
		const about = await askForMarkdown(context, "/about/");
		assert.equal(about.status, 200, "Markdown negotiation succeeds");
		assert.match(about.type, MARKDOWN_TYPE, "/about/ answers Markdown");
		assert.ok(about.variesOnAccept, "negotiated Markdown varies on Accept");
		assert.match(about.body, ABOUT_HEADING);
	}

	// Follows the mobile menu's Blog link, opens the first post card and
	// checks the article it reaches. Resolves to the post's title and path.
	async function readFirstPost(page: Page, verifyHttp: VerifyHttp) {
		await followMobileLink(page, "Blog by John Solly", "/blog/");
		await page
			.getByRole("heading", { name: "Latest Posts!", exact: true })
			.waitFor();
		const card = page.locator("a.post-card-link").first();
		const title = (await textOf(card)).trim();
		const postPath = await attributeOf(card, "href");
		assert.match(postPath, POST_PATH, "the blog links to a public article");
		await leave(page, () => card.click());
		await page.waitForURL(`${origin}${postPath}`);
		assert.equal(
			// The h1 also holds its "#" heading link.
			await page.locator("article h1").evaluate((heading) =>
				[...heading.childNodes]
					.filter((node) => node.nodeType === Node.TEXT_NODE)
					.map((node) => node.textContent)
					.join("")
					.trim(),
			),
			title,
			"article title matches the selected post",
		);
		assert.ok(
			(await textOf(page.locator("article .post-text"))).trim().length > 0,
			"article body is not empty",
		);
		await verifyHttp(page.url());
		return { title, postPath };
	}

	// Searches for `title` with the blog toolbar search (a GET form), and
	// checks that the search page, which fetches /blog/search-index.json,
	// lists the post.
	async function searchFor(
		page: Page,
		verifyHttp: VerifyHttp,
		{ title, postPath }: { readonly title: string; readonly postPath: string },
	) {
		const search = page
			.getByRole("navigation", { name: "Blog navigation" })
			.getByRole("searchbox", { name: "Search posts", exact: true });
		await search.fill(title);
		await leave(page, () => search.press("Enter"));
		await page.waitForURL(
			(url) =>
				url.pathname === "/blog/search/" &&
				url.searchParams.get("searched") === title,
		);
		await page
			.getByRole("heading", { name: "Search posts", exact: true })
			.waitFor();
		await page.getByRole("status").filter({ hasText: RESULT_COUNT }).waitFor();
		assert.ok(
			(
				await page
					.locator(".post-list a.post-card-link")
					.evaluateAll((links) =>
						links.map((link) => link.getAttribute("href")),
					)
			).includes(postPath),
			"search lists the article just read",
		);
		await verifyHttp(page.url());
	}

	async function verifyFeeds(verifyHttp: VerifyHttp) {
		for (const [path, type, root] of FEEDS) {
			// biome-ignore lint/performance/noAwaitInLoops: one feed request at a time keeps the receipt in order.
			const response = await verifyHttp(`${origin}${path}`);
			assert.ok(
				response.headers.get("content-type")?.startsWith(type),
				`${path} has its XML feed type`,
			);
			assert.ok(
				(await response.text()).includes(root),
				`${path} serves a feed document`,
			);
		}
	}

	// Published blog Markdown must negotiate to the selected article, with Vary: Accept.
	async function checkPostMarkdown(
		context: BrowserContext,
		path: string,
		title: string,
	) {
		const post = await askForMarkdown(context, path);
		assert.equal(post.status, 200, "a post asked for as Markdown answers");
		assert.match(
			post.type,
			MARKDOWN_TYPE,
			"a post serves Markdown when Markdown is asked for",
		);
		assert.ok(post.variesOnAccept, "post Markdown varies on Accept");
		assert.equal(
			postFrontmatter.parse(parseFrontmatter(post.body).frontmatter).title,
			title,
			"post Markdown retains the selected article title",
		);
	}

	// Goes home and follows the mobile menu's Recipes link; the library
	// hydrates, though the runner blocks service workers.
	async function openRecipes(page: Page, verifyHttp: VerifyHttp) {
		await leave(page, () => page.goto(origin));
		await followMobileLink(page, "My Recipes", "/recipes/");
		const library = page.locator(".meal-library[data-hydrated=true]");
		await library.waitFor();
		assert.ok(
			(await library.locator(".recipe-card:visible").count()) > 0,
			"the recipe library shows recipe cards",
		);
		await verifyHttp(page.url());
	}

	return {
		origin,
		async smoke({ page, context, releaseSha, verifyHttp }: SmokeContext) {
			await verifyRelease(verifyHttp, releaseSha);
			await browsePortfolio(page, verifyHttp);
			await checkMarkdownNegotiation(context);
			const post = await readFirstPost(page, verifyHttp);
			await searchFor(page, verifyHttp, post);
			await verifyFeeds(verifyHttp);
			await checkPostMarkdown(context, post.postPath, post.title);
			await openRecipes(page, verifyHttp);
		},
		serviceWorker: { ...SERVICE_WORKER, verify: verifyRecipeWorker },
		// Every page's release check, and the library's summaries and search
		// index, load in the background.
		backgroundFetches: (releaseSha) => [
			"/release.json",
			`/recipes/data/summaries/library-${releaseSha}.json`,
			`/recipes/data/search/index-${releaseSha}.json`,
		],
	};
}

/** What the forwarding probe reaches. */
interface ForwardingDeps {
	readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
	readonly deadline: Deadline;
}

/**
 * Posts one info-level probe to `origin`'s client-error function. A POST, so
 * it stays outside the read-only browser scenario. 204 means the production
 * function wrote the probe to CloudWatch through Vercel OIDC; the receiver
 * records it at info level, so it never counts toward the error alarm.
 */
export async function verifyClientErrorForwarding(
	origin: string,
	{ fetch, deadline }: ForwardingDeps,
): Promise<void> {
	const response = await fetch(`${origin}/api/client-error/`, {
		method: "POST",
		headers: { Origin: origin, "Content-Type": "application/json" },
		body: JSON.stringify({ category: FORWARDING_PROBE.category, page: "/" }),
		redirect: "error",
		cache: "no-store",
		signal: deadline(PROBE_MS),
	});
	assert.equal(
		response.status,
		204,
		"client-error forwarding reaches CloudWatch (a 502 means the write failed; read the Vercel runtime log)",
	);
}
