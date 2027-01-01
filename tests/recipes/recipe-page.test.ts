import assert from "node:assert/strict";
import { collectErrors } from "../helpers/browser.ts";
import { DESKTOP, it, PHONE } from "../helpers/fixtures.ts";
import {
	collectDetailParityAndControls,
	collectFlowLeaves,
	countFlowBranches,
	FAMILY_SIDE_LABEL,
	findRecipe,
	hasFocus,
	LEARN_MORE_LABEL,
	MEAL_ID,
	NATIVE_CHECKBOX,
	normalizedLocatorText,
	normalizeText,
	openRecipePage,
	SERVINGS_LABEL,
	SMOOTHIE_ID,
	waitForRecipeReady,
} from "./recipes.helpers.ts";

const MEAL_PATH = `/recipes/${MEAL_ID}/`;
const MEAL_SIDE = "bun_one";
const DRESSING_LABEL = /^Salad dressing/u;
const LINK_COPIED = "Recipe link copied.";

const KNOWN_TOTAL = /80 min ready in/u;
const EIGHT_SERVINGS = /8\s+servings/u;
const OMITTED_PREPARATION = /^Check\b.*°[FC]|^For larger servings,/iu;
const QUANTITY_TEMPLATE = /\{\{[^}]+\}\}/u;

for (const { kind, id, familySelects } of [
	{
		kind: "meal",
		id: MEAL_ID,
		familySelects: [
			{ value: "lemon_yogurt", first: "Lemon yogurt" },
			{ value: "", first: "None" },
		],
	},
	{ kind: "smoothie", id: SMOOTHIE_ID, familySelects: [] },
]) {
	it(`A visitor sees the same ${kind} page with or without JavaScript and can use its cooking controls`, async ({
		site,
		browser,
	}) => {
		const result = await collectDetailParityAndControls(
			browser,
			site.origin,
			id,
		);
		assert.deepEqual(result.staticFamilySelects, familySelects);
		assert.equal(result.staticSideCopyCount, 0);
		assert.deepEqual(result.staticControls, {
			labelTicksBox: true,
			detailsOpen: true,
			shareLink: `/recipes/${id}/`,
			shareIcon: true,
			shareButton: 0,
			methodLink: "https://www.cookingforengineers.com/",
		});
		assert.deepEqual(result.liveBody, result.staticBody);
		assert.deepEqual(result.liveControls, {
			disclosureExpanded: "true",
			vitaminsVisible: true,
			sharedTable: result.expectedSharedTable,
			firstChecked: true,
			secondChecked: true,
			tickedLooksDifferent: true,
		});
		assert.deepEqual(result.checkedAfterReset, [false, false]);
		assert.deepEqual(result.errors, []);
	});
}

for (const { recipe, ingredient, icon } of [
	{
		recipe: "source-asparagus-stuffed-chicken-low-carb-keto",
		ingredient: "garlic salt",
		icon: ["🧂"],
	},
	{
		recipe: "source-one-pan-lemon-butter-chicken-with-asparagus",
		ingredient: "unsalted butter",
		icon: [],
	},
]) {
	it(`A cook sees ${icon.length > 0 ? "a" : "no"} salt shaker beside ${ingredient}`, async ({
		site,
		browser,
	}) => {
		const { page, errors, close } = await openRecipePage(
			browser,
			site.origin,
			`/recipes/${recipe}/`,
		);
		try {
			const name = page
				.getByRole("rowheader")
				.locator(".ingredient-name")
				.getByText(ingredient, { exact: true });
			assert.equal(await name.count(), 1);
			assert.deepEqual(
				await name.locator("xpath=../*[@aria-hidden]").allTextContents(),
				icon,
			);
			assert.deepEqual(errors, []);
		} finally {
			await close();
		}
	});
}

it("A visitor reads a meal's own batch size and timing notes on its page, and an agent in its Markdown", async ({
	site,
	browser,
}) => {
	const { id, capacity, timingNote } = findRecipe("keto-zuppa-toscana");
	const notes = [capacity, timingNote].filter((note) => note !== undefined);
	assert.equal(notes.length, 2);
	for (const javaScriptEnabled of [true, false]) {
		// biome-ignore lint/performance/noAwaitInLoops: one page at a time.
		const { page, errors, close } = await openRecipePage(
			browser,
			site.origin,
			`/recipes/${id}/`,
			{ javaScriptEnabled },
		);
		try {
			const section = page.getByRole("region", {
				name: "Batch size and timing",
			});
			await section.waitFor({ state: "visible" });
			assert.deepEqual(await section.locator("p").allTextContents(), notes);
			assert.deepEqual(errors, []);
		} finally {
			await close();
		}
	}
	const markdown = await fetch(`${site.origin}/recipes/${id}/`, {
		headers: { accept: "text/markdown" },
	});
	assert.match(markdown.headers.get("content-type") ?? "", /^text\/markdown/u);
	const text = await markdown.text();
	for (const note of notes) assert.ok(text.includes(note), note);
});

it("A visitor sees a keto recipe's sides, each with its name, net carb count and notes", async ({
	site,
	browser,
}) => {
	const recipe = findRecipe(MEAL_ID);
	assert.ok(recipe.sides.length > 0, "canonical meal lists keto sides");
	const session = await openRecipePage(browser, site.origin, MEAL_PATH);
	try {
		const items = session.page.locator("[data-recipe-sides] [data-side-id]");
		assert.equal(await items.count(), recipe.sides.length);
		const shown = await items.evaluateAll((nodes) =>
			nodes.map((node) => ({
				name: node.getAttribute("data-side-name"),
				netCarbs: node.getAttribute("data-side-net-carbs"),
				notes: node.getAttribute("data-side-notes"),
				text: node.textContent ?? "",
			})),
		);
		assert.deepEqual(
			shown.map(({ name, netCarbs, notes }) => ({ name, netCarbs, notes })),
			recipe.sides.map((side) => ({
				name: side.name,
				netCarbs: String(side.nutrition.net_carbs_g),
				notes: side.notes,
			})),
		);
		for (const [index, side] of recipe.sides.entries()) {
			const text = normalizeText(shown[index]?.text);
			assert.ok(text.includes(side.name), side.name);
			assert.ok(text.includes(side.notes), side.notes);
			assert.ok(
				text.includes("net carbs"),
				"the carb count is labeled net carbs",
			);
		}
		assert.deepEqual(session.errors, []);
	} finally {
		await session.close();
	}
});

it("An agent reading a keto recipe's Markdown finds each side's name, net carb count and notes", async ({
	site,
}) => {
	const recipe = findRecipe(MEAL_ID);
	const markdown = await fetch(`${site.origin}/recipes/${MEAL_ID}/`, {
		headers: { accept: "text/markdown" },
	});
	assert.match(markdown.headers.get("content-type") ?? "", /^text\/markdown/u);
	const text = await markdown.text();
	assert.ok(text.includes("## Sides"), "Markdown lists the sides section");
	assert.ok(
		text.includes("The carb count is net carbs"),
		"Markdown states that the carb count is net carbs",
	);
	for (const side of recipe.sides) {
		assert.ok(text.includes(side.name), side.name);
		assert.ok(text.includes(side.notes), side.notes);
		assert.ok(
			text.includes(`${side.nutrition.net_carbs_g.toFixed(1)} g net carbs`),
			`${side.name} net carbs`,
		);
	}
});

it("A visitor can change servings and add an optional side without changing base nutrition, and the choice stays in the link and after reload", async ({
	site,
	browser,
}) => {
	const meal = findRecipe(MEAL_ID);
	const sideOption = meal.familyOptions.find(
		(option) => option.id === MEAL_SIDE,
	);
	assert.ok(sideOption, "canonical meal has bun_one side option");

	const session = await openRecipePage(
		browser,
		site.origin,
		`${MEAL_PATH}?servings=6&units=us`,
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

for (const { recipe, own, swap, gone, added, step, nutrition } of [
	{
		recipe: MEAL_ID,
		own: "Lemon yogurt",
		swap: { id: "olive_oil_and_lemon", label: "Olive oil and lemon" },
		gone: ["Plain strained Greek yogurt"],
		// The oil for the air fryer, then the salad's tablespoon.
		added: { name: "Olive oil", measures: ["1 tbsp", "1 tsp"] },
		step: "Whisk olive oil and lemon juice.",
		nutrition: { before: "378 kcal", after: "386 kcal" },
	},
	{
		recipe: "spinach-feta-and-hemp-frittata",
		own: "Olive oil and lemon",
		swap: { id: "lemon_yogurt", label: "Lemon yogurt" },
		gone: [],
		added: { name: "Plain strained Greek yogurt", measures: ["120 g"] },
		step: "During baking, mix yogurt and lemon juice, then toss with the greens.",
		nutrition: { before: "408 kcal", after: "400 kcal" },
	},
]) {
	it(`A cook can have ${swap.label.toLowerCase()} on the ${recipe} salad: its ingredients, step and nutrition follow, and the link keeps it`, async ({
		site,
		browser,
	}) => {
		const { page, errors, close } = await openRecipePage(
			browser,
			site.origin,
			`/recipes/${recipe}/`,
		);
		try {
			const detail = page.locator(".recipe-detail");
			const dressing = detail.getByRole("combobox", {
				name: DRESSING_LABEL,
			});
			const table = detail.locator(".trn-table");
			const stepCell = table
				.locator(".trn-operation")
				.filter({ hasText: step });
			const calories = detail.locator(".nutrition > dl dd").first();
			const chosen = () =>
				dressing.evaluate((select) =>
					select instanceof HTMLSelectElement
						? select.selectedOptions[0]?.textContent
						: null,
				);
			assert.equal(await chosen(), own);
			assert.equal(await calories.textContent(), nutrition.before);
			assert.equal(await stepCell.count(), 0);

			// A check ticked for one dressing's steps does not carry to the other's.
			const firstCheck = table.getByRole("checkbox").first();
			await firstCheck.click();
			await dressing.selectOption(swap.id);
			assert.equal(await firstCheck.isChecked(), false);

			const showsSwap = async () => {
				assert.equal(await chosen(), swap.label);
				assert.equal(await calories.textContent(), nutrition.after);
				assert.equal(await stepCell.count(), 1);
				const names = await table
					.getByRole("rowheader")
					.locator(".ingredient-name")
					.allTextContents();
				assert.deepEqual(
					gone.filter((name) => names.includes(name)),
					[],
				);
				const rows = table
					.getByRole("rowheader")
					.filter({ has: page.getByText(added.name, { exact: true }) });
				const measures = await rows
					.locator(".ingredient-measures")
					.allTextContents();
				assert.deepEqual(
					measures.map((text) => text.split(" / ")[0]),
					added.measures,
				);
			};
			await showsSwap();
			// Later choices keep the checks ticked for this dressing.
			await firstCheck.click();
			const servings = detail.getByRole("combobox", { name: SERVINGS_LABEL });
			await servings.selectOption("8");
			assert.equal(await firstCheck.isChecked(), true);
			await servings.selectOption("4");
			assert.equal(new URL(page.url()).searchParams.get("dressing"), swap.id);
			await page.reload();
			await waitForRecipeReady(page);
			await showsSwap();
			assert.deepEqual(errors, []);
		} finally {
			await close();
		}
	});
}

it("A visitor sees a publisher recipe's equipment, times, source link and net carbs help", async ({
	site,
	browser,
}) => {
	const ranch = findRecipe("source-keto-slow-cooker-zesty-ranch-chicken");
	const honeyMustard = findRecipe(
		"source-honey-mustard-chicken-sheet-pan-dinner-keto-low-carb",
	);
	const honeyMustardTotal = new RegExp(
		`${honeyMustard.totalMax} min ready in`,
		"u",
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
			honeyMustardTotal,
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
		await page
			.getByRole("combobox", { name: SERVINGS_LABEL })
			.selectOption("8");
		assert.match(
			(await page.locator(".detail-facts").textContent()) ?? "",
			EIGHT_SERVINGS,
		);
		assert.deepEqual(errors, []);
	} finally {
		await session.close();
	}
});

it("A phone visitor can cook through a recipe and check off steps as the page resizes and prints, without sideways scrolling", async ({
	site,
	browser,
}) => {
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: PHONE,
	});
	try {
		const page = await context.newPage();
		const errors: string[] = collectErrors(page, { warnings: true });
		for (const id of [
			"source-15-minute-broccoli-chicken-in-cream-cheese-sundried-tomato-sauce",
			"lemon-salmon-and-asparagus",
			SMOOTHIE_ID,
		]) {
			const recipe = findRecipe(id);
			const leaves = collectFlowLeaves(recipe.flow.root);
			// biome-ignore lint/performance/noAwaitInLoops: one browser page verifies each recipe sequentially across viewport resizes.
			await page.setViewportSize(PHONE);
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
			await page.setViewportSize(DESKTOP);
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
			await page.setViewportSize(PHONE);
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
			viewport: PHONE,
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

it("A phone visitor can open the notation guide and close it with Escape or Close, and focus returns to its button", async ({
	site,
	browser,
}) => {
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

		await learnMore.click();
		await dialog.waitFor();
		await page.waitForFunction(() =>
			Boolean(document.activeElement?.closest("[role=dialog]")),
		);
		const focusOnDialog = await hasFocus(dialog);
		await page.keyboard.press("Escape");
		await dialog.waitFor({ state: "detached" });
		const afterEscape = await hasFocus(learnMore);

		await learnMore.click();
		await dialog
			.getByRole("button", { name: "Close and continue recipe" })
			.click();
		await dialog.waitFor({ state: "detached" });

		assert.deepEqual(
			{
				focusOnDialog,
				afterEscape,
				afterClose: await hasFocus(learnMore),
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

it("A visitor can copy a recipe's link with Share this recipe and is told it was copied", async ({
	site,
	browser,
}) => {
	// Headless Chromium on Linux has no share sheet, so the button copies the
	// link once the site may write to the clipboard; the share sheet itself has
	// no test.
	const expectedUrl = `${site.origin}${MEAL_PATH}?servings=4&units=us&starch=`;

	const allowed = await openRecipePage(browser, site.origin, MEAL_PATH, {
		permissions: ["clipboard-write", "clipboard-read"],
	});
	try {
		const share = allowed.page.locator(".recipe-share");
		await share.getByRole("button", { name: "Share this recipe" }).click();
		const status = share.getByRole("status");
		await status.filter({ hasText: LINK_COPIED }).waitFor();
		assert.equal(await normalizedLocatorText(status), LINK_COPIED);
		assert.equal(
			await allowed.page.evaluate(() => navigator.clipboard.readText()),
			expectedUrl,
		);
		assert.deepEqual(allowed.errors, []);
	} finally {
		await allowed.close();
	}
});

it('A visitor can mark a recipe "I made this", and the mark lasts across reloads and updates when they cook it again', async ({
	site,
	browser,
}) => {
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP,
		reducedMotion: "reduce",
	});
	try {
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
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
			await hasFocus(madeBox),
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
