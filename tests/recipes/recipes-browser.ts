// Black-box browser helpers for the recipe integration suites.
import type { Browser, BrowserContext, Locator, Page } from "playwright";
import { collectErrors, waitForHydration } from "../browser.ts";
import { normalizeText } from "./canonical-recipes.ts";

export const DESKTOP_VIEWPORT = { width: 1280, height: 900 } as const;
export const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
export const SERVINGS_LABEL = /^Servings/u;
export const FAMILY_SIDE_LABEL = /^Add a side/u;
export const VITAMINS_LABEL = /^Vitamins & minerals/u;
export const LEARN_MORE_LABEL = "Learn more about Tabular Recipe Notation";

export interface OpenPageOptions {
	viewport?: { width: number; height: number };
	javaScriptEnabled?: boolean;
	reducedMotion?: "reduce" | "no-preference";
	warnings?: boolean;
	/** Browser permissions granted to the site, such as "clipboard-write". */
	permissions?: string[];
	/**
	 * Installs Playwright's clock before the page loads. Time still flows; a
	 * test runs the page's timers ahead only to show one never fires.
	 */
	installClock?: boolean;
}

export interface OpenedPage {
	context: BrowserContext;
	page: Page;
	errors: string[];
	close: () => Promise<void>;
}

export async function normalizedLocatorText(locator: Locator): Promise<string> {
	return normalizeText(await locator.textContent());
}

export async function waitForLibraryReady(page: Page): Promise<void> {
	await waitForHydration(page);
	await page.locator("[data-hydrated=true]").waitFor();
	await page.waitForFunction(
		() =>
			document.querySelector("#meal-results")?.getAttribute("aria-busy") ===
			"false",
	);
}

export async function waitForRecipeReady(page: Page): Promise<void> {
	await waitForHydration(page);
	await page.locator("[data-preferences-ready=true]").waitFor();
	await page.getByRole("button", { name: "Print recipe" }).waitFor();
}

/** Follows `link` to the library page at `urlPattern` and waits for it to settle. */
export async function followLibraryLink(
	page: Page,
	link: Locator,
	urlPattern: string,
): Promise<void> {
	await Promise.all([page.waitForURL(urlPattern), link.click()]);
	await waitForLibraryReady(page);
}

/**
 * Opens `url` in a fresh context with service workers blocked, collecting
 * its errors, and waits with `ready` when JavaScript runs.
 */
async function openPage(
	browser: Browser,
	url: string,
	options: OpenPageOptions,
	ready: (page: Page) => Promise<void>,
): Promise<OpenedPage> {
	const javaScriptEnabled = options.javaScriptEnabled ?? true;
	const context = await browser.newContext({
		serviceWorkers: "block",
		javaScriptEnabled,
		viewport: options.viewport ?? DESKTOP_VIEWPORT,
		reducedMotion: options.reducedMotion ?? "reduce",
		permissions: options.permissions ?? [],
	});
	const page = await context.newPage();
	const errors = collectErrors(page, {
		warnings: options.warnings ?? false,
		ignoreBlockedSw: true,
	});
	if (options.installClock) await page.clock.install();
	await page.goto(url);
	if (javaScriptEnabled) await ready(page);
	return { context, page, errors, close: () => context.close() };
}

export function openRecipePage(
	browser: Browser,
	origin: string,
	path: string,
	options: OpenPageOptions = {},
): Promise<OpenedPage> {
	return openPage(browser, `${origin}${path}`, options, waitForRecipeReady);
}

export function openLibraryPage(
	browser: Browser,
	origin: string,
	path: string,
	options: OpenPageOptions = {},
): Promise<OpenedPage> {
	return openPage(browser, `${origin}${path}`, options, waitForLibraryReady);
}
