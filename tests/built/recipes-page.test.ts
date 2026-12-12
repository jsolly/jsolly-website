import assert from "node:assert/strict";
import type { Browser, Locator } from "playwright";
import { afterAll as after, beforeAll as before, it } from "vitest";
import { collectErrors } from "./pages.mjs";
import {
	collectFlowLeaves,
	DESKTOP_VIEWPORT,
	FAMILY_SIDE_LABEL,
	type FlowNode,
	findRecipe,
	isFlowBranch,
	LEARN_MORE_LABEL,
	loadCanonicalRecipes,
	MOBILE_VIEWPORT,
	normalizedLocatorText,
	normalizeText,
	openRecipePage,
	SERVINGS_LABEL,
	type StaticSite,
	startBrowser,
	startStaticSite,
	VITAMINS_LABEL,
	waitForRecipeReady,
} from "./recipes-helpers.ts";

const MEAL_ID = "greek-turkey-patties";
const MEAL_PATH = `/recipes/${MEAL_ID}/`;
const MEAL_SIDE = "bun_one";
const SMOOTHIE_ID = "strawberry-avocado-smoothie";

// biome-ignore lint/security/noSecrets: CSS selector, not credential material.
const NATIVE_CHECKBOX = 'input[type="checkbox"]';
const MISSING_TOTAL = /Not provided ready in/u;
const KNOWN_TOTAL = /80 min ready in/u;
const OMITTED_PREPARATION = /^Check\b.*°[FC]|^For larger servings,/iu;
const QUANTITY_TEMPLATE = /\{\{[^}]+\}\}/u;

let site: StaticSite | undefined;
let browser: Browser | undefined;

before(async () => {
	site = await startStaticSite();
	browser = await startBrowser();
});

after(async () => {
	await browser?.close();
	await site?.close();
});

function countFlowBranches(node: FlowNode): number {
	if (!isFlowBranch(node)) return 0;
	return (
		1 +
		node.children.reduce((total, child) => total + countFlowBranches(child), 0)
	);
}

function blockSharing(): void {
	Object.defineProperty(Navigator.prototype, "share", {
		value: undefined,
		configurable: true,
	});
	Object.defineProperty(Navigator.prototype, "clipboard", {
		value: {
			writeText: () =>
				Promise.reject(
					new DOMException("clipboard blocked", "NotAllowedError"),
				),
		},
		configurable: true,
	});
}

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
	};
}

async function collectDetailParityAndControls(id: string) {
	if (!site || !browser) {
		throw new Error("Test site and browser must be initialized");
	}
	const { recipes } = await loadCanonicalRecipes();
	const recipe = findRecipe(recipes, id);

	const plain = await openRecipePage(browser, site.origin, `/recipes/${id}/`, {
		javaScriptEnabled: false,
		viewport: DESKTOP_VIEWPORT,
	});
	const live = await openRecipePage(browser, site.origin, `/recipes/${id}/`, {
		viewport: DESKTOP_VIEWPORT,
		warnings: true,
	});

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
		const nativeFirst = staticDetail
			.locator(`${NATIVE_CHECKBOX}:visible`)
			.first();
		await staticDetail
			.locator("th.trn-ingredient label:visible")
			.first()
			.click();
		const disclosure = staticDetail.locator("details.nutrient-disclosure");
		await disclosure.locator("summary").click();
		const staticControls = {
			nativeChecks: (await staticDetail.locator(NATIVE_CHECKBOX).count()) > 0,
			labelTicksBox: await nativeFirst.isChecked(),
			shadcnChecks: await staticDetail
				.locator("[data-slot=checkbox]:visible")
				.count(),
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
			firstChecked: await first.getAttribute("aria-checked"),
			secondChecked: await second.getAttribute("aria-checked"),
			struckRows: await liveDetail.locator("th.trn-ingredient.checked").count(),
			nativeChecks: await liveDetail.locator(NATIVE_CHECKBOX).count(),
			tickedLooksDifferent,
		};

		await liveDetail
			.getByRole("button", { name: "Reset cooking checks" })
			.click();
		const struckAfterReset = await liveDetail
			.locator("th.trn-ingredient.checked")
			.count();

		return {
			expectedSharedTable: recipe.sharedTable,
			staticFamilySelects,
			staticSideCopyCount,
			staticControls,
			liveBody,
			staticBody,
			liveControls,
			struckAfterReset,
			errors: live.errors,
		};
	} finally {
		await live.close();
		await plain.close();
	}
}

it("meal page matches between no-JS and hydrated renders with working cooking controls", {
	timeout: 30_000,
}, async () => {
	const result = await collectDetailParityAndControls(MEAL_ID);
	assert.deepEqual(result.staticFamilySelects, [{ value: "", first: "None" }]);
	assert.equal(result.staticSideCopyCount, 0);
	assert.deepEqual(result.staticControls, {
		nativeChecks: true,
		labelTicksBox: true,
		shadcnChecks: 0,
		detailsOpen: true,
		shareLink: `/recipes/${MEAL_ID}/`,
		shareIcon: true,
		shareButton: 0,
		methodLink: "https://www.cookingforengineers.com/",
	});
	assert.deepEqual(result.liveBody, result.staticBody);
	assert.deepEqual(result.liveControls, {
		disclosureExpanded: "true",
		vitaminsVisible: true,
		sharedTable: result.expectedSharedTable,
		firstChecked: "true",
		secondChecked: "true",
		struckRows: 2,
		nativeChecks: 0,
		tickedLooksDifferent: true,
	});
	assert.equal(result.struckAfterReset, 0);
	assert.deepEqual(result.errors, []);
});

it("smoothie page matches between no-JS and hydrated renders with working cooking controls", {
	timeout: 30_000,
}, async () => {
	const result = await collectDetailParityAndControls(SMOOTHIE_ID);
	assert.deepEqual(result.staticFamilySelects, []);
	assert.equal(result.staticSideCopyCount, 0);
	assert.deepEqual(result.staticControls, {
		nativeChecks: true,
		labelTicksBox: true,
		shadcnChecks: 0,
		detailsOpen: true,
		shareLink: `/recipes/${SMOOTHIE_ID}/`,
		shareIcon: true,
		shareButton: 0,
		methodLink: "https://www.cookingforengineers.com/",
	});
	assert.deepEqual(result.liveBody, result.staticBody);
	assert.deepEqual(result.liveControls, {
		disclosureExpanded: "true",
		vitaminsVisible: true,
		sharedTable: result.expectedSharedTable,
		firstChecked: "true",
		secondChecked: "true",
		struckRows: 2,
		nativeChecks: 0,
		tickedLooksDifferent: true,
	});
	assert.equal(result.struckAfterReset, 0);
	assert.deepEqual(result.errors, []);
});

it("servings, optional side, and sideDiners keep base nutrition intact, sync the URL, and persist across reload", {
	timeout: 30_000,
}, async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const meal = findRecipe(recipes, MEAL_ID);
	const sideOption = meal.familyOptions.find(
		(option) => option.id === MEAL_SIDE,
	);
	assert.ok(sideOption, "canonical meal has bun_one side option");

	const session = await openRecipePage(
		browser,
		site.origin,
		`${MEAL_PATH}?servings=6&units=us`,
		{ initScript: blockSharing },
	);
	try {
		const { page, errors } = session;
		const detail = page.locator(".recipe-detail");
		const sideSelect = detail.getByRole("combobox", {
			name: FAMILY_SIDE_LABEL,
		});
		assert.equal(await sideSelect.inputValue(), "");
		assert.equal(
			await detail.locator(".family-box p, .side-nutrition").count(),
			0,
		);

		await detail
			.getByRole("combobox", { name: SERVINGS_LABEL })
			.selectOption("8");
		assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), {
			servings: "8",
			units: "us",
			starch: "",
		});
		await page.reload();
		await waitForRecipeReady(page);
		assert.equal(
			await detail.getByRole("combobox", { name: SERVINGS_LABEL }).inputValue(),
			"8",
		);
		assert.equal(await sideSelect.inputValue(), "");

		const baseNutritionBefore = await detail
			.locator(".nutrition > dl dd")
			.allTextContents();
		await sideSelect.selectOption(MEAL_SIDE);
		await detail
			.getByRole("combobox", { name: "People having this side", exact: true })
			.selectOption("8");

		const sideNutritionText = await normalizedLocatorText(
			detail.locator(".side-nutrition"),
		);
		assert.ok(
			sideNutritionText.startsWith(
				`Side only, per person: ${sideOption.nutrition.kcal.toFixed(0)} kcal · Protein ${sideOption.nutrition.protein_g.toFixed(0)} g · Fat `,
			),
			sideNutritionText,
		);
		assert.ok(
			sideNutritionText.includes(
				`Carbs ${sideOption.nutrition.carbs_g.toFixed(0)} g · Fiber ${sideOption.nutrition.fiber_g.toFixed(0)} g · Net carbs ${sideOption.nutrition.net_carbs_g.toFixed(0)} g. Base nutrition below excludes this side.`,
			),
			sideNutritionText,
		);
		assert.deepEqual(
			await detail.locator(".nutrition > dl dd").allTextContents(),
			baseNutritionBefore,
		);

		const share = page.locator(".recipe-share");
		await share.getByRole("button", { name: "Share this recipe" }).click();
		await share.getByRole("link").waitFor();
		assert.deepEqual(
			{
				facts: await normalizedLocatorText(detail.locator(".detail-facts")),
				sideLine: await normalizedLocatorText(detail.locator(".family-box p")),
				cucumber: await normalizedLocatorText(
					detail.locator("th.trn-ingredient strong").first(),
				),
				link: await share.getByRole("link").getAttribute("href"),
				errors,
			},
			{
				facts:
					"15 min active time / base batch 8 servings 40 min / base batch ready in",
				sideLine: "360 g / 12.7 oz Bun · for 8 people · serve separately",
				cucumber: "about 2 large cucumbers / 600 g / 1.32 lb",
				link: `${site.origin}${MEAL_PATH}?servings=8&units=us&starch=greek-turkey-patties%3Abun_one&sideDiners=8`,
				errors: [],
			},
		);

		await page.reload();
		await waitForRecipeReady(page);
		assert.equal(
			await detail.getByRole("combobox", { name: SERVINGS_LABEL }).inputValue(),
			"8",
		);
		assert.equal(await sideSelect.inputValue(), MEAL_SIDE);

		await page.emulateMedia({ media: "print" });
		assert.equal(await detail.locator(".family-box").isVisible(), false);
		assert.equal(await detail.locator(".side-nutrition").isVisible(), false);
		await page.emulateMedia({ media: "screen" });

		await sideSelect.selectOption("");
		assert.equal(await sideSelect.inputValue(), "");
		assert.equal(
			await detail.locator(".family-box p, .side-nutrition").count(),
			0,
		);
		assert.deepEqual(
			await detail.locator(".nutrition > dl dd").allTextContents(),
			baseNutritionBefore,
		);
	} finally {
		await session.close();
	}

	// Shared link opens directly at six servings with the chosen side.
	const shared = await openRecipePage(
		browser,
		site.origin,
		`${MEAL_PATH}?servings=6&starch=${MEAL_ID}:${MEAL_SIDE}`,
	);
	try {
		const detail = shared.page.locator(".recipe-detail");
		assert.deepEqual(
			{
				servings: await detail
					.getByRole("combobox", { name: SERVINGS_LABEL })
					.inputValue(),
				side: await detail
					.getByRole("combobox", { name: FAMILY_SIDE_LABEL })
					.inputValue(),
				facts: await normalizedLocatorText(detail.locator(".detail-facts")),
				sideLine: await normalizedLocatorText(detail.locator(".family-box p")),
				errors: shared.errors,
			},
			{
				servings: "6",
				side: MEAL_SIDE,
				facts:
					"15 min active time / base batch 6 servings 40 min / base batch ready in",
				sideLine: "270 g / 9.52 oz Bun · for 6 people · serve separately",
				errors: [],
			},
		);
	} finally {
		await shared.close();
	}
});

it("publisher recipes show equipment icons, known or absent times, source links, and net carbs help without provenance prose", async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const ranch = findRecipe(
		recipes,
		"source-keto-slow-cooker-zesty-ranch-chicken",
	);

	const session = await openRecipePage(
		browser,
		site.origin,
		"/recipes/source-honey-mustard-chicken-sheet-pan-dinner-keto-low-carb/",
		{ warnings: true },
	);
	try {
		const { page, errors } = session;
		const operationTools = page.locator(
			".recipe-detail .trn-table .operation-tools",
		);
		assert.ok((await operationTools.count()) > 0);
		assert.equal(
			await operationTools.evaluateAll((groups) =>
				groups.every((group) => {
					const icon = group.querySelector("svg");
					return (
						icon?.getAttribute("role") === "img" &&
						Boolean(icon.getAttribute("aria-label"))
					);
				}),
			),
			true,
		);
		assert.match(
			(await page.locator(".detail-facts").textContent()) ?? "",
			MISSING_TOTAL,
		);
		assert.match(
			(await page.locator(".print-document .detail-facts").textContent()) ?? "",
			MISSING_TOTAL,
		);
		assert.equal(
			await page.locator(".source-credit a").getAttribute("href"),
			"https://farmlifediy.com/honey-mustard-chicken-sheet-pan-dinner-keto-low-carb/",
		);

		await page.goto(
			`${site.origin}/recipes/source-keto-slow-cooker-zesty-ranch-chicken/`,
		);
		await waitForRecipeReady(page);
		assert.equal(
			await page
				.locator(".nutrition > dl > div")
				.filter({ has: page.locator("dt", { hasText: "Net carbs" }) })
				.locator("dd")
				.textContent(),
			`${ranch.nutrition.net_carbs_g.toFixed(0)} g`,
		);
		assert.equal(
			await page.locator(".recipe-body .nutrition-assumptions").count(),
			0,
		);
		assert.equal(
			await page
				.locator(
					'.recipe-body [aria-label="Source notes"], .recipe-body [aria-label="Recipe method"]',
				)
				.count(),
			0,
		);
		const help = page.getByRole("button", { name: "What are net carbs?" });
		await help.focus();
		await help.press("Enter");
		await page
			.getByText("Total carbohydrates minus fiber and recorded erythritol.", {
				exact: false,
			})
			.first()
			.waitFor();
		await help.press("Escape");

		await page.goto(`${site.origin}/recipes/source-perfect-roast-chicken/`);
		await waitForRecipeReady(page);
		assert.match(
			(await page.locator(".detail-facts").textContent()) ?? "",
			KNOWN_TOTAL,
		);
		assert.match(
			(await page.locator(".print-document .detail-facts").textContent()) ?? "",
			KNOWN_TOTAL,
		);
		await page
			.getByRole("combobox", { name: SERVINGS_LABEL })
			.selectOption("8");
		assert.equal(
			await page.getByRole("combobox", { name: SERVINGS_LABEL }).inputValue(),
			"8",
		);
		assert.deepEqual(errors, []);
	} finally {
		await session.close();
	}
});

it("mobile flow preserves ingredient order, operation icons, and check sync across resize and print media without overflow", {
	timeout: 45_000,
}, async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: MOBILE_VIEWPORT,
	});
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, {
		warnings: true,
		ignoreBlockedSw: true,
	});
	try {
		for (const id of [
			"source-15-minute-broccoli-chicken-in-cream-cheese-sundried-tomato-sauce",
			"lemon-salmon-and-asparagus",
			SMOOTHIE_ID,
		]) {
			const recipe = findRecipe(recipes, id);
			const leaves = collectFlowLeaves(recipe.flow.root);
			// biome-ignore lint/performance/noAwaitInLoops: one browser page verifies each recipe sequentially across viewport resizes.
			await page.setViewportSize(MOBILE_VIEWPORT);
			await page.goto(`${site.origin}/recipes/${id}/`);
			await waitForRecipeReady(page);

			const mobile = page.locator(".recipe-body .mobile-flow");
			assert.equal(await mobile.isVisible(), true);
			assert.equal(
				await mobile
					.locator(".branch-join")
					.evaluateAll((steps) =>
						steps.every((step) =>
							Boolean(
								step.querySelector(
									".operation-tools svg[role=img][aria-label]",
								),
							),
						),
					),
				true,
			);
			const mobileOperations = (
				await mobile.locator(".branch-join p").allTextContents()
			).map(normalizeText);
			assert.ok(mobileOperations.length > 0);
			assert.equal(
				await mobile.locator(".mobile-ingredient").count(),
				leaves.length,
			);
			assert.deepEqual(
				await mobile.locator(".ingredient-name").allTextContents(),
				leaves.map((ingredientId) => {
					const found = recipe.ingredients.find(
						(item) => item.id === ingredientId,
					);
					assert.ok(found, `${id} contains ingredient ${ingredientId}`);
					return found.name;
				}),
			);

			const preparation =
				(await mobile.locator(".mobile-prep").textContent()) ?? "";
			const keptNotes = recipe.flow.prep.filter(
				(note) => !OMITTED_PREPARATION.test(note),
			);
			for (const note of keptNotes) {
				for (const fragment of note
					.split(QUANTITY_TEMPLATE)
					.map((part) => part.trim())
					.filter((part) => part.length > 0)) {
					assert.ok(
						preparation.includes(fragment),
						`${id} mobile prep retains "${fragment}"`,
					);
				}
			}

			assert.equal(
				await page.evaluate(
					() => document.documentElement.scrollWidth > innerWidth,
				),
				false,
				`${id} has zero horizontal overflow at 390px`,
			);

			await mobile.getByRole("checkbox").first().check();
			await page.setViewportSize(DESKTOP_VIEWPORT);
			const desktop = page.locator(".recipe-body .trn-frame");
			assert.equal(
				await desktop.getByRole("checkbox").first().isChecked(),
				true,
			);
			assert.deepEqual(
				await mobile.locator(".mobile-ingredient strong").allTextContents(),
				await desktop.locator("th.trn-ingredient strong").allTextContents(),
			);
			const desktopOperationsText = (
				await desktop.locator("td.trn-operation").allTextContents()
			)
				.map(normalizeText)
				.join(" ");
			assert.equal(
				mobileOperations.length,
				countFlowBranches(recipe.flow.root),
				`${id} renders every canonical flow operation on mobile`,
			);
			for (const operation of mobileOperations) {
				assert.ok(
					desktopOperationsText.includes(operation),
					`${id} desktop table includes mobile operation "${operation}"`,
				);
			}

			await desktop
				.getByRole("button", { name: "Reset cooking checks" })
				.click();
			await page.setViewportSize(MOBILE_VIEWPORT);
			assert.equal(
				await mobile.getByRole("checkbox").first().isChecked(),
				false,
			);
		}

		// Scaled eight-serving recipe keeps mobile and desktop quantities aligned and prints desktop table.
		await page.goto(
			`${site.origin}/recipes/lemon-salmon-and-asparagus/?servings=8`,
		);
		await waitForRecipeReady(page);
		assert.equal(
			await page.getByRole("combobox", { name: SERVINGS_LABEL }).inputValue(),
			"8",
		);
		const scaledMobile = page.locator(".recipe-body .mobile-flow");
		assert.deepEqual(
			await scaledMobile.locator(".mobile-ingredient strong").allTextContents(),
			[
				"about 57 spears / 908 g / 2 lb",
				"2 tbsp / 27 g / 30 mL",
				"1 tsp / 3 g / 0.11 oz",
				"1360 g / 3 lb",
				"2 tbsp / 27 g / 30 mL",
				"1 tsp / 3 g / 0.11 oz",
				"A pinch",
				"2 tsp / 4 g / 0.14 oz",
				"juice of about 1 ¼ lemons / 60 g / 58 mL",
				"40 g / 1.41 oz",
			],
		);
		assert.deepEqual(
			await scaledMobile.locator(".mobile-ingredient strong").allTextContents(),
			await page
				.locator(".recipe-body .trn-frame th.trn-ingredient strong")
				.allTextContents(),
		);
		await page.emulateMedia({ media: "print" });
		assert.equal(
			await page.locator(".print-document .trn-frame").isVisible(),
			true,
		);
		assert.equal(
			await page.locator(".print-document .mobile-flow").isVisible(),
			false,
		);
		await page.emulateMedia({ media: "screen" });

		// No-JS mobile renders native checkboxes and inline net carbs explanation.
		const plain = await browser.newContext({
			javaScriptEnabled: false,
			viewport: MOBILE_VIEWPORT,
		});
		try {
			const native = await plain.newPage();
			await native.goto(`${site.origin}/recipes/lemon-salmon-and-asparagus/`);
			const checkbox = native
				.locator(".recipe-body .mobile-flow")
				.locator(NATIVE_CHECKBOX)
				.first();
			await checkbox.check();
			assert.equal(await checkbox.isChecked(), true);
			assert.equal(
				await native
					.getByRole("button", { name: "What are net carbs?" })
					.count(),
				0,
			);
			assert.equal(
				await native
					.getByText("Total carbohydrates minus fiber.", { exact: true })
					.isVisible(),
				true,
			);
		} finally {
			await plain.close();
		}
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("narrow mobile keeps notation control inside the viewport and dialog returns focus on Escape and Close", async () => {
	assert.ok(site && browser);
	const session = await openRecipePage(browser, site.origin, MEAL_PATH, {
		viewport: { width: 320, height: 812 },
	});
	try {
		const { page, errors } = session;
		const learnMore = page.getByRole("button", { name: LEARN_MORE_LABEL });
		assert.equal(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			true,
			"narrow recipe page keeps the notation control inside the viewport",
		);
		const dialog = page.getByRole("dialog", {
			name: "Tabular Recipe Notation",
		});
		const focusOnLearnMore = () =>
			learnMore.evaluate((element) => document.activeElement === element);

		await learnMore.click();
		await dialog.waitFor();
		await page.waitForFunction(() =>
			Boolean(document.activeElement?.closest("[role=dialog]")),
		);
		const focusOnDialog = await dialog.evaluate(
			(element) => document.activeElement === element,
		);
		await page.keyboard.press("Escape");
		await dialog.waitFor({ state: "detached" });
		const afterEscape = await focusOnLearnMore();

		await learnMore.click();
		await dialog
			.getByRole("button", { name: "Close and continue recipe" })
			.click();
		await dialog.waitFor({ state: "detached" });

		assert.deepEqual(
			{
				focusOnDialog,
				afterEscape,
				afterClose: await focusOnLearnMore(),
				errors,
			},
			{
				focusOnDialog: true,
				afterEscape: true,
				afterClose: true,
				errors: [],
			},
		);
	} finally {
		await session.close();
	}
});

it("share link handles cancel, clipboard fallback, and manual copy link UX", async () => {
	assert.ok(site && browser);
	const session = await openRecipePage(browser, site.origin, MEAL_PATH);
	const expectedUrl = `${site.origin}${MEAL_PATH}?servings=4&units=us&starch=`;
	const scenarios = [
		{ failure: "cancel", expectedStatus: "", expectsError: false },
		{
			failure: "share-permission",
			expectedStatus: "Recipe link copied.",
			expectsError: false,
		},
		{
			failure: "share-unexpected",
			expectedStatus: "Recipe link copied.",
			expectsError: true,
		},
		{
			failure: "copy-permission",
			expectedStatus: "Copy this recipe link:",
			expectsError: false,
		},
		{
			failure: "copy-unexpected",
			expectedStatus: "Copy this recipe link:",
			expectsError: true,
		},
		{
			failure: "unavailable",
			expectedStatus: "Copy this recipe link:",
			expectsError: false,
		},
	] as const;

	try {
		const { page, errors } = session;
		const share = page.locator(".recipe-share");
		for (const { failure, expectedStatus, expectsError } of scenarios) {
			errors.length = 0;
			// biome-ignore lint/performance/noAwaitInLoops: each scenario reconfigures navigator share/clipboard on the same page.
			await page.evaluate((scenario) => {
				Object.defineProperty(navigator, "share", {
					value: ["cancel", "share-permission", "share-unexpected"].includes(
						scenario,
					)
						? () => {
								if (scenario === "cancel") {
									return Promise.reject(
										new DOMException("Cancelled", "AbortError"),
									);
								}
								if (scenario === "share-permission") {
									return Promise.reject(
										new DOMException("Share denied", "NotAllowedError"),
									);
								}
								return Promise.reject(new Error("Share service failed"));
							}
						: undefined,
					configurable: true,
				});
				Object.defineProperty(navigator, "clipboard", {
					value:
						scenario === "unavailable"
							? undefined
							: {
									writeText: () => {
										if (scenario === "copy-permission") {
											return Promise.reject(
												new DOMException("Copy denied", "NotAllowedError"),
											);
										}
										if (scenario === "copy-unexpected") {
											return Promise.reject(
												new Error("Clipboard service failed"),
											);
										}
										return Promise.resolve();
									},
								},
					configurable: true,
				});
			}, failure);

			await share.getByRole("button", { name: "Share this recipe" }).click();
			if (expectedStatus) {
				await share
					.getByRole("status")
					.filter({ hasText: expectedStatus })
					.waitFor();
			}
			const statusText = (await share.getByRole("status").textContent()) ?? "";
			const isManualFallback = expectedStatus === "Copy this recipe link:";
			assert.equal(
				isManualFallback
					? statusText.replace(expectedUrl, "").trim()
					: statusText,
				expectedStatus,
				failure,
			);
			assert.deepEqual(
				await share
					.getByRole("link")
					.evaluateAll((links) =>
						links.map((link) =>
							link instanceof HTMLAnchorElement ? link.href : "",
						),
					),
				isManualFallback ? [expectedUrl] : [],
				failure,
			);
			assert.equal(
				errors.length > 0,
				expectsError,
				`${failure} error reporting`,
			);
		}
	} finally {
		await session.close();
	}
});

it('"I made this" and "Made it today" persist across reloads and update when cooked again on a later day', {
	timeout: 30_000,
}, async () => {
	assert.ok(site && browser);
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP_VIEWPORT,
		reducedMotion: "reduce",
	});
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
	try {
		await page.clock.install();
		await page.clock.setSystemTime(new Date(2026, 9, 20, 12, 0, 0));

		await page.goto(`${site.origin}${MEAL_PATH}`);
		await waitForRecipeReady(page);

		const madeBox = page.getByRole("checkbox", {
			name: "I made this",
			exact: true,
		});
		const madeToday = page.getByRole("button", {
			name: "Made it today",
			exact: true,
		});

		assert.equal(await madeBox.isChecked(), false);
		assert.equal(await madeToday.count(), 0);

		await madeBox.check();
		assert.equal(await madeBox.isChecked(), true);
		await page.getByText("Last made Oct 20, 2026", { exact: true }).waitFor();
		assert.equal(await madeToday.count(), 0);

		// Reload on the same day keeps the mark and date.
		await page.reload();
		await waitForRecipeReady(page);
		assert.equal(await madeBox.isChecked(), true);
		await page.getByText("Last made Oct 20, 2026", { exact: true }).waitFor();
		assert.equal(await madeToday.count(), 0);

		// On a later day, "Made it today" appears and updates the saved date.
		await page.clock.setSystemTime(new Date(2026, 9, 24, 12, 0, 0));
		await page.reload();
		await waitForRecipeReady(page);
		assert.equal(await madeBox.isChecked(), true);
		await page.getByText("Last made Oct 20, 2026", { exact: true }).waitFor();
		await madeToday.waitFor({ state: "visible" });

		await madeToday.click();
		await page.getByText("Last made Oct 24, 2026", { exact: true }).waitFor();
		await page
			.getByRole("status")
			.filter({ hasText: "Marked made today, Oct 24, 2026." })
			.waitFor();
		assert.equal(await madeToday.count(), 0);
		assert.equal(
			await madeBox.evaluate((element) => document.activeElement === element),
			true,
			'focus moves to "I made this" after "Made it today" removes itself',
		);

		await page.reload();
		await waitForRecipeReady(page);
		assert.equal(await madeBox.isChecked(), true);
		await page.getByText("Last made Oct 24, 2026", { exact: true }).waitFor();

		// Unchecking clears the mark across reloads.
		await madeBox.uncheck();
		assert.equal(await madeBox.isChecked(), false);
		await page.reload();
		await waitForRecipeReady(page);
		assert.equal(await madeBox.isChecked(), false);
		assert.equal(
			await page.getByText("Last made", { exact: false }).count(),
			0,
		);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});
