// Shared canonical data loaders and black-box browser helpers for built recipe suites.
import { readFile } from "node:fs/promises";
import type { Browser, BrowserContext, Locator, Page } from "playwright";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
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
const RECIPES_PATH = new URL(
	"../../src/components/recipes/recipes.json",
	import.meta.url,
);
const RETIRED_PATH = new URL(
	"../../src/components/recipes/retired-recipes.json",
	import.meta.url,
);

interface CanonicalNutrition {
	kcal: number;
	protein_g: number;
	carbs_g: number;
	fiber_g: number;
	net_carbs_g: number;
}

interface CanonicalIngredient {
	id: string;
	name: string;
	state: string;
	note: string;
	amount: number;
	unit: string;
}

interface CanonicalStep {
	title: string;
	text: string;
}

interface CanonicalSource {
	label: string;
	url: string;
}

interface CanonicalFamilyOption {
	id: string;
	label: string;
	amount: number;
	unit: string;
	nutrition: CanonicalNutrition;
}

interface CanonicalImage {
	src: string;
	cardSrcset: string;
	detailSrcset: string;
	alt: string;
	caption: string;
}

export interface FlowBranchNode {
	action: string;
	children: FlowNode[];
}

interface FlowLeafNode {
	ingredientId: string;
}

export type FlowNode = FlowBranchNode | FlowLeafNode;

export interface CanonicalRecipe {
	id: string;
	title: string;
	type: "meal" | "smoothie";
	proteinType: string;
	vegetarian: boolean;
	appliancesNeeded: string[];
	sharedTable: string;
	safety?: string;
	limitations: string[];
	ingredients: CanonicalIngredient[];
	steps: CanonicalStep[];
	sources: CanonicalSource[];
	sourceRecipe?: {
		nutritionBasis?: string;
	};
	nutrition: CanonicalNutrition;
	familyOptions: CanonicalFamilyOption[];
	image: CanonicalImage;
	flow: {
		prep: string[];
		root: FlowNode;
	};
}

interface RetiredRecipe {
	id: string;
	title: string;
	type: "meal" | "smoothie";
	replacementId: string | null;
}

export interface CanonicalRecipeCatalog {
	recipes: CanonicalRecipe[];
	retired: RetiredRecipe[];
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
	initScript?: () => void;
}

export interface OpenedPage {
	context: BrowserContext;
	page: Page;
	errors: string[];
	close: () => Promise<void>;
}

let cachedCatalog: Promise<CanonicalRecipeCatalog> | undefined;

export function loadCanonicalRecipes(): Promise<CanonicalRecipeCatalog> {
	cachedCatalog ??= Promise.all([
		readFile(RECIPES_PATH, "utf8"),
		readFile(RETIRED_PATH, "utf8"),
	]).then(([recipesRaw, retiredRaw]) => {
		const parsedRecipes: { recipes: CanonicalRecipe[] } =
			JSON.parse(recipesRaw);
		const parsedRetired: RetiredRecipe[] = JSON.parse(retiredRaw);
		return { recipes: parsedRecipes.recipes, retired: parsedRetired };
	});
	return cachedCatalog;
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

export function isFlowBranch(node: FlowNode): node is FlowBranchNode {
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
	});
	if (options.initScript) {
		await context.addInitScript(options.initScript);
	}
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
	});
	if (options.initScript) {
		await context.addInitScript(options.initScript);
	}
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, {
		warnings: options.warnings ?? false,
		ignoreBlockedSw: true,
	});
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
