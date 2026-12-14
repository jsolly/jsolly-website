import type { Browser, BrowserContext, Page } from "playwright";
import { collectErrors, stubOffOrigin } from "../browser.helpers.ts";
import { DESKTOP } from "../suite.helpers.ts";

/** The recipe section's path, which is also the scope of its service worker. */
export const RECIPES = "/recipes/";
const WAIT_MS = 15_000;

interface CspViolation {
	directive: string;
	blocked: string;
	policy: string;
}

/**
 * A page to visit: its `path`, the off-origin `hosts` it must request, an
 * optional `prepare` step that brings it into the state under test, and the
 * `redirect` target it must end on.
 */
export interface CspPageSpec {
	path: string;
	hosts: readonly string[];
	prepare?: (page: Page) => Promise<void>;
	redirect?: string;
}

declare global {
	interface Window {
		__violations?: CspViolation[];
	}
}

/**
 * Settles once `context` has requested every `expected` host or given up on
 * one, with an error naming each host it never requested within WAIT_MS (or
 * before the context closed). It never rejects, so a visit that fails earlier
 * leaves no stray rejection behind. Start it before navigating so no request
 * goes unseen.
 */
async function missedHosts(
	context: BrowserContext,
	expected: readonly string[],
): Promise<readonly Error[]> {
	const outcomes = await Promise.all(
		expected.map((host) =>
			context
				.waitForEvent("request", {
					predicate: (request) => new URL(request.url()).host === host,
					timeout: WAIT_MS,
				})
				.then(
					() => null,
					(error: unknown) =>
						new Error(`the page never requested ${host}`, { cause: error }),
				),
		),
	);
	return outcomes.filter((outcome) => outcome !== null);
}

/**
 * Visits `path` on `origin` in a fresh context and reports what the page did:
 * the CSP header and meta policies it came with, every `securitypolicyviolation`
 * it raised, its page errors, the off-origin hosts it requested and the
 * service worker scope it registered.
 */
async function visit(
	browser: Browser,
	origin: string,
	{ path, hosts: expected, prepare, redirect }: CspPageSpec,
) {
	const context = await browser.newContext({
		viewport: DESKTOP,
	});
	const hosts = await stubOffOrigin(context, origin);
	await context.addInitScript(() => {
		window.__violations = [];
		document.addEventListener("securitypolicyviolation", (event) => {
			window.__violations?.push({
				directive: event.effectiveDirective,
				blocked: event.blockedURI,
				policy: event.originalPolicy,
			});
		});
	});
	const page = await context.newPage();
	page.setDefaultTimeout(WAIT_MS);
	const errors: string[] = collectErrors(page);
	const missed = missedHosts(context, expected);
	try {
		const target = redirect ? `${origin}${redirect}` : undefined;
		const redirected = target
			? page.waitForResponse(
					(candidate) =>
						candidate.url() === target &&
						candidate.request().resourceType() === "document",
				)
			: undefined;
		let response = await page.goto(`${origin}${path}`, {
			waitUntil: redirect ? "commit" : "load",
		});
		if (redirected && target) {
			response = await redirected;
			await page.waitForURL(target, { waitUntil: "load" });
		}
		await page.evaluate(() => {
			for (const element of document.querySelectorAll("img, iframe")) {
				if (
					element instanceof HTMLImageElement ||
					element instanceof HTMLIFrameElement
				) {
					element.loading = "eager";
				}
			}
		});
		await prepare?.(page);
		await page.waitForFunction(
			() =>
				!document.querySelector("astro-island[ssr]") &&
				Array.from(document.images).every((image) => image.complete),
		);
		const misses = await missed;
		if (misses.length > 0) {
			throw new AggregateError(
				misses,
				misses.map(({ message }) => message).join("; "),
			);
		}
		if (path.startsWith(RECIPES)) {
			await page.waitForFunction(() => navigator.serviceWorker.controller);
		}
		return {
			header: response?.headers()["content-security-policy"],
			metaPolicies: await page
				.locator('meta[http-equiv="content-security-policy"]')
				.evaluateAll((metas) =>
					metas.map((meta) => meta.getAttribute("content") ?? ""),
				),
			violations: await page.evaluate(() => window.__violations ?? []),
			requested: [...hosts].toSorted((a, b) => a.localeCompare(b, "en")),
			workerScope: await page.evaluate(
				async () =>
					(await navigator.serviceWorker.getRegistration())?.scope ?? null,
			),
			errors,
		};
	} finally {
		await context.close();
	}
}

/** Visits each of `specs` in turn, pairing every spec with what its visit found. */
export async function visitAll(
	browser: Browser,
	origin: string,
	specs: readonly CspPageSpec[],
) {
	const results: {
		spec: CspPageSpec;
		result: Awaited<ReturnType<typeof visit>>;
	}[] = [];
	for (const spec of specs) {
		// biome-ignore lint/performance/noAwaitInLoops: run one page at a time so each page's off-origin requests stay isolated.
		results.push({ spec, result: await visit(browser, origin, spec) });
	}
	return results;
}

const PROTEINS = /^Proteins:/u;

/** Waits for the first post card of a search, then makes the card images load eagerly. */
export async function loadSearchResults(page: Page) {
	await page.locator(".post-card").first().waitFor();
	await page.evaluate(() => {
		for (const image of document.querySelectorAll(".post-card img")) {
			if (image instanceof HTMLImageElement) {
				image.loading = "eager";
			}
		}
	});
}

/** Opens the recipe page's Tabular Recipe Notation dialog. */
export async function openMethodDialog(page: Page) {
	await page
		.getByRole("button", { name: "Learn more about Tabular Recipe Notation" })
		.click();
	await page.getByRole("dialog").waitFor();
}

/** Opens the library's Proteins filter popover and closes it with Escape, then opens the nutrition help popover. */
export async function openLibraryPopovers(page: Page) {
	await waitForLibraryHydrated(page);
	await page.getByRole("button", { name: PROTEINS }).click();
	await page.locator(".multi-options").waitFor();
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "About nutrition filters" }).click();
	await page.locator(".nutrition-help").waitFor();
}

/**
 * Waits for the library's `data-hydrated` marker alone. `waitForLibraryReady`
 * (tests/recipes/recipes-browser.ts) also waits for every island to hydrate
 * and for the results to stop being busy.
 */
export async function waitForLibraryHydrated(page: Page) {
	await page.locator("[data-hydrated=true]").waitFor();
}

/**
 * Waits for the recipe's `.recipe-detail` section alone. `waitForRecipeReady`
 * (tests/recipes/recipes-browser.ts) also waits for every island to hydrate,
 * for the saved settings to load and for the Print recipe button.
 */
export async function waitForRecipeDetail(page: Page) {
	await page.locator(".recipe-detail").waitFor();
}
