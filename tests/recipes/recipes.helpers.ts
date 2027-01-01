import type { Browser, BrowserContext, Locator, Page } from "playwright";
import { z } from "zod";
import { parseCanonicalLibrary } from "../../src/components/recipes/recipe-schema.server.ts";
// The committed recipe registries and pure helpers over them, for the suites
// that hold built recipe pages to their canonical data.
import recipesFile from "../../src/components/recipes/recipes.json" with {
	type: "json",
};
import retiredFile from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import type {
	CanonicalRecipe,
	FlowNode,
	FlowOperation,
} from "../../src/components/recipes/types.ts";
import { collectErrors, waitForHydration } from "../helpers/browser.ts";
import { DESKTOP } from "../helpers/fixtures.ts";

const SPACES = /\s+/gu;

export type { CanonicalRecipe };

/** The committed recipes, read through the schema the build reads them with. */
export const recipes: readonly CanonicalRecipe[] =
	parseCanonicalLibrary(recipesFile).recipes;
export const retiredRecipes = retiredFile;

export function findRecipe(id: string): CanonicalRecipe {
	const found = recipes.find((recipe) => recipe.id === id);
	if (!found) {
		throw new Error(`Canonical recipe not found: ${id}`);
	}
	return found;
}

function isFlowBranch(node: FlowNode): node is FlowOperation {
	return "children" in node;
}

export function collectFlowLeaves(node: FlowNode): string[] {
	if (isFlowBranch(node)) {
		return node.children.flatMap(collectFlowLeaves);
	}
	return [node.ingredientId];
}

export function countFlowBranches(node: FlowNode): number {
	if (!isFlowBranch(node)) return 0;
	return (
		1 +
		node.children.reduce((total, child) => total + countFlowBranches(child), 0)
	);
}

export function normalizeText(value: string | null | undefined): string {
	return (value ?? "").replace(SPACES, " ").trim();
}

/** Orders strings by UTF-16 code unit, as Array sort does by default. */
export function sortStrings(values: readonly string[]): string[] {
	return values.toSorted();
}

/** Orders strings by the locale's collation, where `sortStrings` orders by code unit. */
export const byText = (a: string, b: string) => a.localeCompare(b);

// Black-box browser helpers for the recipe integration suites.

export const COLLECTIONS = { meal: "meals", smoothie: "smoothies" } as const;

export const SERVINGS_LABEL = /^Servings/u;
export const FAMILY_SIDE_LABEL = /^Add a side/u;
const VITAMINS_LABEL = /^Vitamins & minerals/u;
/** The reader's saved settings in localStorage, as docs/recipes.md documents the record. */
export const SETTINGS_KEY = "recipes-settings-v1";
export const LEARN_MORE_LABEL = "Learn more about Tabular Recipe Notation";

export interface OpenPageOptions {
	viewport?: { width: number; height: number };
	javaScriptEnabled?: boolean;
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
		viewport: options.viewport ?? DESKTOP,
		reducedMotion: "reduce",
		permissions: options.permissions ?? [],
	});
	try {
		const page = await context.newPage();
		const errors = collectErrors(page, { warnings: options.warnings ?? false });
		if (options.installClock) await page.clock.install();
		await page.goto(url);
		if (javaScriptEnabled) await ready(page);
		return { context, page, errors, close: () => context.close() };
	} catch (error) {
		await context.close();
		throw error;
	}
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

async function waitForCookingTimesReady(page: Page): Promise<void> {
	await waitForHydration(page);
	await page.getByRole("searchbox", { name: "Search foods" }).waitFor();
}

export function openCookingTimesPage(
	browser: Browser,
	origin: string,
	options: OpenPageOptions = {},
): Promise<OpenedPage> {
	return openPage(
		browser,
		`${origin}/recipes/cooking-times/`,
		options,
		waitForCookingTimesReady,
	);
}

/**
 * Which of `choices` (label by id) the library's `filter` offers, by id. With
 * JavaScript the choices are in a panel, which this opens and closes again.
 */
export async function offeredChoices(
	page: Page,
	filter: "Proteins" | "Carbs",
	choices: Readonly<Record<string, string>>,
	javaScriptEnabled: boolean,
): Promise<string[]> {
	const panel = page.getByRole("dialog", {
		name: `${filter} choices`,
		exact: true,
	});
	if (javaScriptEnabled) {
		await page.getByRole("button", { name: `${filter}:` }).click();
		await panel.getByRole("checkbox").first().waitFor({ state: "visible" });
	}
	const offered = await Promise.all(
		Object.entries(choices).map(async ([id, name]) => {
			const choice = page.getByRole("checkbox", { name, exact: true });
			return (await choice.count()) > 0 ? [id] : [];
		}),
	);
	if (javaScriptEnabled) {
		await page.keyboard.press("Escape");
		await panel.waitFor({ state: "detached" });
	}
	return offered.flat();
}

/** Narrows the library to fish meals with its Proteins filter. */
export async function onlyFish(page: Page): Promise<void> {
	const panel = page.getByRole("dialog", {
		name: "Proteins choices",
		exact: true,
	});
	await page.getByRole("button", { name: "Proteins:" }).click();
	await panel.getByRole("checkbox", { name: "Fish", exact: true }).check();
	await page.keyboard.press("Escape");
	await panel.waitFor({ state: "detached" });
	await waitForLibraryReady(page);
}

/** Sends `page` what the back/forward cache does: it is left, `away` happens, and it shows again. */
export async function showFromMemory(
	page: Page,
	away: () => Promise<void>,
): Promise<void> {
	const send = (type: "pagehide" | "pageshow") =>
		page.evaluate((name) => {
			window.dispatchEvent(new PageTransitionEvent(name, { persisted: true }));
		}, type);
	await send("pagehide");
	await away();
	await send("pageshow");
}

// Focus readers for the keyboard scenarios.

/** Whether `locator`'s element holds keyboard focus. */
export function hasFocus(locator: Locator): Promise<boolean> {
	return locator.evaluate((element) => element === document.activeElement);
}

/** Waits until `locator`'s element holds keyboard focus. */
export async function focusReaches(locator: Locator): Promise<void> {
	const handle = await locator.elementHandle();
	await locator
		.page()
		.waitForFunction((element) => element === document.activeElement, handle);
}

/** Whether keyboard focus is inside an element matching `selector`. */
export function focusWithin(page: Page, selector: string): Promise<boolean> {
	return page.evaluate(
		(within) => Boolean(document.activeElement?.closest(within)),
		selector,
	);
}

/**
 * Lets two animation frames pass, so focus moves a component queued (such as
 * an autofocus after opening) have run.
 */
export function afterTwoFrames(page: Page): Promise<void> {
	return page.evaluate(
		() =>
			new Promise<void>((resolve) => {
				requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
			}),
	);
}

// Readers for the recipe cards a library page shows: how many recipes match
// in the hydrated library, and every card across the native no-JavaScript
// pages.

const NO_MATCHES = /^No (?:saved )?recipes match/u;
const SHOWN_OF_TOTAL = /^\d+ of (?<total>\d+) recipes shown$/u;
// biome-ignore lint/security/noSecrets: public shuffle state form field selector
export const SHUFFLE_SEED_FIELD = 'input[name="seed"]';

/** The ids of the recipes whose cards the page shows, in the order shown. */
export function visibleCardIds(page: Page): Promise<string[]> {
	return page
		.locator(".recipe-card a.title-button")
		.evaluateAll((links) =>
			links.map((link) => link.getAttribute("data-recipe-id") ?? ""),
		);
}

/**
 * How many recipes match, as the reader reads it once the library settles:
 * none when it says so, the total under "Load more recipes" while more
 * remain, and otherwise the cards on the page.
 */
export async function matchCount(page: Page): Promise<number> {
	await waitForLibraryReady(page);
	const results = page.locator("#meal-results");
	const status = (await results.locator(".no-results").textContent()) ?? "";
	if (NO_MATCHES.test(status.trim())) return 0;
	const progress = await results.locator(".load-more p").allTextContents();
	if (progress.length === 0) return (await visibleCardIds(page)).length;
	const { total } = SHOWN_OF_TOTAL.exec(progress.join("").trim())?.groups ?? {
		total: undefined,
	};
	if (total === undefined)
		throw new Error(`Unexpected load-more progress: ${progress.join(" ")}`);
	return Number(total);
}

export async function matchingCardIds(
	page: Page,
	expectedTotal: number,
): Promise<string[]> {
	const total = await matchCount(page);
	if (total !== expectedTotal)
		throw new Error(`${total} recipes match, not ${expectedTotal}.`);
	return sortStrings(await visibleCardIds(page));
}

/**
 * The ids of every card across the native pages of the results the page
 * shows, following Next recipes to the last page and returning to the page it
 * started on (a shuffled one by its seed).
 */
export async function allPaginatedCardIds(page: Page): Promise<string[]> {
	const start = new URL(page.url());
	if (start.searchParams.get("shuffle") === "1") {
		start.searchParams.delete("shuffle");
		start.searchParams.set(
			"seed",
			await page.locator(SHUFFLE_SEED_FIELD).inputValue(),
		);
	}
	const ids: string[] = [];
	let hasNext = true;
	while (hasNext) {
		// biome-ignore lint/performance/noAwaitInLoops: each native page must load before following Next recipes.
		ids.push(...(await visibleCardIds(page)));
		const next = page.getByRole("link", { name: "Next recipes", exact: true });
		hasNext = (await next.count()) > 0;
		if (!hasNext) break;
		await Promise.all([page.waitForEvent("load"), next.click()]);
	}
	if (page.url() !== start.href) {
		await page.goto(start.href);
	}
	return ids;
}

// Headless Chromium has no print dialog: window.print() fires beforeprint and
// afterprint, then returns. A page therefore holds its print state only while
// the browser prints, so these tests read it then, under print media, from an
// afterprint listener added before the page's own, which restores the page.
// The page's window.print() stays the browser's.

/** One element a print probe matched, as the printed page showed it. */
const printedElement = z.object({
	visible: z.boolean(),
	/** The element's rendered text (innerText) under print media. */
	text: z.string(),
	textContent: z.string(),
	label: z.string().nullable(),
});
type PrintedElement = z.infer<typeof printedElement>;
/** The page as the browser printed it: the document's print mark and each probe's matches. */
const printedPage = z.object({
	mark: z.string().nullable(),
	probes: z.record(z.string(), z.array(printedElement)),
});
export type PrintedPage = z.infer<typeof printedPage>;

/** The CSS selectors a print probe reads, by name. */
type Probes = Readonly<Record<string, string>>;

/**
 * Runs in the page before its scripts, so this afterprint listener precedes
 * the page's: it reads every probe while the page is still prepared to print.
 */
function recordPrints(probes: Probes): void {
	const isRecorder = (value: unknown): value is (page: unknown) => void =>
		typeof value === "function";
	const renderedText = (element: Element) => {
		if (!(element instanceof HTMLElement)) return element.textContent ?? "";
		// biome-ignore lint/performance/useDomNodeTextContent: printed text depends on the print layout, which only innerText reads.
		return element.innerText;
	};
	const read = (element: Element) => {
		const { width, height } = element.getBoundingClientRect();
		return {
			// Playwright's visibility: a non-empty box that is not visibility: hidden.
			visible:
				width > 0 &&
				height > 0 &&
				getComputedStyle(element).visibility !== "hidden",
			text: renderedText(element),
			textContent: element.textContent ?? "",
			label: element.getAttribute("aria-label"),
		};
	};
	addEventListener("afterprint", () => {
		const page = {
			mark: document.documentElement.getAttribute("data-recipe-print"),
			probes: Object.fromEntries(
				Object.entries(probes).map(([name, selector]) => [
					name,
					Array.from(document.querySelectorAll(selector), read),
				]),
			),
		};
		if ("recordPrintedPage" in window && isRecorder(window.recordPrintedPage))
			window.recordPrintedPage(page);
	});
}

/** The pages a context prints, in order; `next` resolves to the next one printed. */
export async function watchPrints(context: BrowserContext, probes: Probes) {
	const printed: PrintedPage[] = [];
	const waiting: ((page: PrintedPage) => void)[] = [];
	let taken = 0;
	await context.exposeFunction("recordPrintedPage", (page: unknown) => {
		const parsed = printedPage.parse(page);
		printed.push(parsed);
		waiting.shift()?.(parsed);
	});
	await context.addInitScript(recordPrints, probes);
	return {
		/** How many pages printed so far. */
		get count() {
			return printed.length;
		},
		next(): Promise<PrintedPage> {
			const ready = printed[taken];
			taken += 1;
			if (ready) return Promise.resolve(ready);
			return new Promise((resolve) => {
				waiting.push(resolve);
			});
		},
	};
}

/** A probe's matches; a probe the test never set up fails loudly. */
export function matches(
	page: PrintedPage,
	probe: string,
): readonly PrintedElement[] {
	const found = page.probes[probe];
	if (!found) throw new Error(`No print probe named ${probe}`);
	return found;
}

/** How a probe's matches printed: all "shown", none ("hidden"), "mixed", or "absent". */
export function shown(page: PrintedPage, probe: string) {
	const found = matches(page, probe);
	if (found.length === 0) return "absent";
	if (found.every((element) => element.visible)) return "shown";
	return found.some((element) => element.visible) ? "mixed" : "hidden";
}

/** Whether any of a probe's matches printed. */
export const anyShown = (page: PrintedPage, probe: string) =>
	matches(page, probe).some((element) => element.visible);

const texts = (page: PrintedPage, probe: string) =>
	matches(page, probe).map((element) => normalizeText(element.text));
export const textContents = (page: PrintedPage, probe: string) =>
	matches(page, probe).map((element) => normalizeText(element.textContent));

/**
 * Clicks `control`, found as the reader sees it, with print media on so the
 * page prints under it. Print media hides the control itself, so the click
 * is dispatched rather than aimed.
 */
export async function clickWhilePrinting(page: Page, control: Locator) {
	const element = await control.elementHandle();
	try {
		await page.emulateMedia({ media: "print" });
		await element.dispatchEvent("click");
	} finally {
		await element.dispose();
	}
}

// What a printed recipe page and a printed cooking copy show, read from the
// pages the print probes below record, and the recipe page opened to
// print.

export const MEAL_ID = "greek-turkey-patties";
export const SMOOTHIE_ID = "strawberry-avocado-smoothie";

/** How a recipe page prints: its cooking copy alone, chrome and nutrition hidden. */
export const RECIPE_PAGE_PRINTED = {
	document: "shown",
	flowTitle: "shown",
	table: "shown",
	paperChecks: "shown",
	buttons: "hidden",
	header: "hidden",
	mobileMenu: "hidden",
	breadcrumbs: "hidden",
	footer: "hidden",
	nutrition: "hidden",
	nutrientContent: "hidden",
	pills: "hidden",
	photo: "hidden",
	summary: "hidden",
};

/** How each probe of RECIPE_PAGE_PRINTED printed. */
export const recipePageLayout = (page: PrintedPage) =>
	Object.fromEntries(
		Object.keys(RECIPE_PAGE_PRINTED).map((probe) => [
			probe,
			shown(page, probe),
		]),
	);

/**
 * Opens the meal's page at a phone's width with the mobile menu and the
 * vitamins disclosure open, so that restoring both after printing shows.
 */
export async function openRecipeForPrint(
	context: BrowserContext,
	origin: string,
) {
	const page = await context.newPage();
	const errors: string[] = collectErrors(page);
	await page.goto(`${origin}/recipes/${MEAL_ID}/`);
	await waitForRecipeReady(page);
	await page.getByRole("button", { name: "Toggle mobile menu" }).click();
	await page.locator("#mobile-menu").waitFor({ state: "visible" });
	const content = page.locator(".recipe-content");
	await content.getByRole("button", { name: VITAMINS_LABEL }).click();
	await content.locator(".nutrient-content").waitFor({ state: "visible" });
	return { page, errors };
}

/** The recipe page as the reader sees it again once printing ends. */
export async function readRestoredRecipePage(page: Page) {
	return {
		mark: await page.locator("html").getAttribute("data-recipe-print"),
		header: await page.locator("#site-header").isVisible(),
		mobileMenu: await page.locator("#mobile-menu").isVisible(),
		detail: await page.locator(".recipe-detail").isVisible(),
		nutrientContent: await page
			.locator(".recipe-content .nutrient-content")
			.isVisible(),
	};
}

/** What a printed cooking copy shows, to compare a recipe page's with a card's. */
export function cookingCopy(printed: PrintedPage) {
	return {
		title: textContents(printed, "title"),
		rows: texts(printed, "rows"),
		nutritionShown: anyShown(printed, "nutrition"),
		pillsShown: anyShown(printed, "pills"),
	};
}

/**
 * Whether the smoothie's printed packet weighs every ingredient recorded in
 * grams for six servings: half as much again as its recorded four.
 */
export function printsAtSixServings(
	printed: PrintedPage,
	{ title, ingredients }: CanonicalRecipe,
): boolean {
	const packet = matches(printed, "articles").find(
		({ label }) => label === title,
	);
	return ingredients
		.filter(({ unit }) => unit === "g")
		.every(({ amount }) => packet?.textContent.includes(`${amount * 1.5} g`));
}

/** The packets a print showed, with their accessible names. */
export const packets = (printed: PrintedPage) =>
	matches(printed, "packet").map(({ visible, label }) => ({ visible, label }));

// Readers for a recipe page's detail as the no-JavaScript and hydrated
// renders show it.

// biome-ignore lint/security/noSecrets: CSS selector, not credential material.
export const NATIVE_CHECKBOX = 'input[type="checkbox"]';

async function readRecipeBodySnapshot(body: Locator) {
	return {
		appliances: normalizeText(
			await body.locator(".detail-appliances").textContent(),
		),
		facts: normalizeText(await body.locator(".detail-facts").textContent()),
		image: await body.locator(".recipe-photo img").getAttribute("src"),
		flow: (
			await body.locator(".trn-table tr:not(.reset-checks-row)").allInnerTexts()
		).map(normalizeText),
		macros: (await body.locator(".nutrition > dl dd").allTextContents()).map(
			normalizeText,
		),
		nutrients: (
			await body.locator(".daily-values:visible").allInnerTexts()
		).map(normalizeText),
		family: (await body.locator(".family-box p").allTextContents()).map(
			normalizeText,
		),
		sharedTable: (await body.locator(".shared-table p").allTextContents()).map(
			normalizeText,
		),
		sides: (await body.locator(".recipe-sides li").allInnerTexts()).map(
			normalizeText,
		),
	};
}

export async function collectDetailParityAndControls(
	browser: Browser,
	origin: string,
	id: string,
) {
	const recipe = findRecipe(id);

	const plain = await openRecipePage(browser, origin, `/recipes/${id}/`, {
		javaScriptEnabled: false,
		viewport: DESKTOP,
	});
	let live: OpenedPage;
	try {
		live = await openRecipePage(browser, origin, `/recipes/${id}/`, {
			viewport: DESKTOP,
			warnings: true,
		});
	} catch (error) {
		await plain.close();
		throw error;
	}

	try {
		const staticDetail = plain.page.locator(".recipe-detail");
		const staticFamilySelects = await staticDetail
			.locator(".family-box select")
			.evaluateAll((selects) =>
				selects.map((element) =>
					element instanceof HTMLSelectElement
						? {
								value: element.value,
								first: element.options[0]?.textContent ?? "",
							}
						: null,
				),
			);
		const staticSideCopyCount = await staticDetail
			.locator(".family-box p, .side-nutrition")
			.count();
		const staticFirst = staticDetail.getByRole("checkbox").first();
		await staticDetail
			.locator("th.trn-ingredient label:visible")
			.first()
			.click();
		const disclosure = staticDetail.locator("details.nutrient-disclosure");
		await disclosure.locator("summary").click();
		const staticControls = {
			labelTicksBox: await staticFirst.isChecked(),
			detailsOpen: await disclosure.evaluate(
				(element) => element instanceof HTMLDetailsElement && element.open,
			),
			shareLink: await staticDetail
				.getByRole("link", { name: "Share recipe link" })
				.getAttribute("href"),
			shareIcon: await staticDetail
				.getByRole("link", { name: "Share recipe link" })
				.locator("svg")
				.isVisible(),
			shareButton: await staticDetail
				.getByRole("button", { name: "Share this recipe" })
				.count(),
			methodLink: await staticDetail
				.locator("a.learn-method")
				.getAttribute("href"),
		};

		const liveDetail = live.page.locator(".recipe-detail");
		const vitaminsTrigger = liveDetail.getByRole("button", {
			name: VITAMINS_LABEL,
		});
		await vitaminsTrigger.click();
		const liveBody = await readRecipeBodySnapshot(
			liveDetail.locator(".recipe-body"),
		);
		const staticBody = await readRecipeBodySnapshot(
			staticDetail.locator(".recipe-body"),
		);

		const checks = liveDetail.getByRole("checkbox");
		const first = checks.nth(0);
		const second = checks.nth(1);
		await first.click();
		await liveDetail
			.locator("th.trn-ingredient label:visible")
			.nth(1)
			.locator("strong")
			.click();
		const background = (box: Locator) =>
			box.evaluate((element) => getComputedStyle(element).backgroundColor);
		const tickedLooksDifferent =
			(await background(first)) !== (await background(checks.nth(2)));
		const liveControls = {
			disclosureExpanded: await vitaminsTrigger.getAttribute("aria-expanded"),
			vitaminsVisible: await liveDetail
				.locator(".nutrient-disclosure dl")
				.isVisible(),
			sharedTable: await liveDetail.locator(".shared-table p").textContent(),
			firstChecked: await first.isChecked(),
			secondChecked: await second.isChecked(),
			tickedLooksDifferent,
		};

		await liveDetail
			.getByRole("button", { name: "Reset cooking checks" })
			.click();
		const checkedAfterReset = [
			await first.isChecked(),
			await second.isChecked(),
		];

		return {
			expectedSharedTable: recipe.sharedTable,
			staticFamilySelects,
			staticSideCopyCount,
			staticControls,
			liveBody,
			staticBody,
			liveControls,
			checkedAfterReset,
			errors: live.errors,
		};
	} finally {
		await live.close();
		await plain.close();
	}
}
