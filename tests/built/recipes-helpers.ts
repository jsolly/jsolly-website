// Shared canonical data loaders and black-box browser helpers for built recipe suites.
import type { Browser, BrowserContext, Locator, Page } from "playwright";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { parseCanonicalLibrary } from "../../src/components/recipes/recipe-schema.server.ts";
import recipesFile from "../../src/components/recipes/recipes.json" with {
	type: "json",
};
import retired from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import type {
	CanonicalRecipe,
	FlowNode,
	FlowOperation,
} from "../../src/components/recipes/types.ts";
import {
	collectErrors,
	exists,
	readBuilt,
	robotsMeta,
	serveStatic,
	waitForHydration,
} from "./pages.mjs";

export const DIST = "dist";
export const DESKTOP_VIEWPORT = { width: 1280, height: 900 } as const;
export const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
export const SERVINGS_LABEL = /^Servings/u;
export const FAMILY_SIDE_LABEL = /^Add a side/u;
export const VITAMINS_LABEL = /^Vitamins & minerals/u;
export const LEARN_MORE_LABEL = "Learn more about Tabular Recipe Notation";

const SPACES = /\s+/gu;

export type { CanonicalRecipe, FlowNode };

export interface CanonicalRecipeCatalog {
	readonly recipes: readonly CanonicalRecipe[];
	readonly retired: typeof retired;
}

export interface StaticSite {
	origin: string;
	close: () => Promise<void>;
}

export interface OpenPageOptions {
	viewport?: { width: number; height: number };
	javaScriptEnabled?: boolean;
	reducedMotion?: "reduce" | "no-preference";
	warnings?: boolean;
	/** Browser permissions granted to the site, such as "clipboard-write". */
	permissions?: string[];
	/** Installs Playwright's clock before the page loads, so a test can run its timers on demand. */
	installClock?: boolean;
}

export interface OpenedPage {
	context: BrowserContext;
	page: Page;
	errors: string[];
	close: () => Promise<void>;
}

/** The committed registries, read through the schema the build reads them with. */
export function loadCanonicalRecipes(): Promise<CanonicalRecipeCatalog> {
	return Promise.resolve({
		recipes: parseCanonicalLibrary(recipesFile).recipes,
		retired,
	});
}

export function findRecipe(
	recipes: readonly CanonicalRecipe[],
	id: string,
): CanonicalRecipe {
	const found = recipes.find((recipe) => recipe.id === id);
	if (!found) {
		throw new Error(`Canonical recipe not found: ${id}`);
	}
	return found;
}

export function isFlowBranch(node: FlowNode): node is FlowOperation {
	return "children" in node;
}

export function collectFlowLeaves(node: FlowNode): string[] {
	if (isFlowBranch(node)) {
		return node.children.flatMap(collectFlowLeaves);
	}
	return [node.ingredientId];
}

export function normalizeText(value: string | null | undefined): string {
	return (value ?? "").replace(SPACES, " ").trim();
}

export async function normalizedLocatorText(locator: Locator): Promise<string> {
	return normalizeText(await locator.textContent());
}

export function sortStrings(values: readonly string[]): string[] {
	return [...values].sort((left, right) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
}

export async function startStaticSite(root = DIST): Promise<StaticSite> {
	const site: StaticSite = await serveStatic(root);
	return site;
}

export async function startBrowser(): Promise<Browser> {
	const browser: Browser = await launchLoopbackBrowser();
	return browser;
}

export function readBuiltDocument<T>(
	path: string,
	read: (document: Document) => T,
	root = DIST,
): Promise<T> {
	return readBuilt(path, read, root);
}

export function fileExists(path: string): Promise<boolean> {
	return exists(path);
}

export function readRobotsMeta(
	path: string,
	root = DIST,
): Promise<string | null> {
	return robotsMeta(path, root);
}

export async function waitForPageHydration(page: Page): Promise<void> {
	await waitForHydration(page);
}

export async function waitForLibraryReady(page: Page): Promise<void> {
	await waitForPageHydration(page);
	await page.locator("[data-hydrated=true]").waitFor();
	await page.waitForFunction(
		() =>
			document.querySelector("#meal-results")?.getAttribute("aria-busy") ===
			"false",
	);
}

export async function waitForRecipeReady(page: Page): Promise<void> {
	await waitForPageHydration(page);
	await page.locator("[data-preferences-ready=true]").waitFor();
	await page.getByRole("button", { name: "Print recipe" }).waitFor();
}

export async function openRecipePage(
	browser: Browser,
	origin: string,
	path: string,
	options: OpenPageOptions = {},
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
	const errors: string[] = collectErrors(page, {
		warnings: options.warnings ?? false,
		ignoreBlockedSw: true,
	});
	await page.goto(`${origin}${path}`);
	if (javaScriptEnabled) {
		await waitForRecipeReady(page);
	}
	return {
		context,
		page,
		errors,
		close: () => context.close(),
	};
}

export async function openLibraryPage(
	browser: Browser,
	origin: string,
	path: string,
	options: OpenPageOptions = {},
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
	const errors: string[] = collectErrors(page, {
		warnings: options.warnings ?? false,
		ignoreBlockedSw: true,
	});
	if (options.installClock) await page.clock.install();
	await page.goto(`${origin}${path}`);
	if (javaScriptEnabled) {
		await waitForLibraryReady(page);
	}
	return {
		context,
		page,
		errors,
		close: () => context.close(),
	};
}
