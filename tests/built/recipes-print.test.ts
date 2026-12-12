import assert from "node:assert/strict";
import type { Browser, Locator } from "playwright";
import { afterAll as after, beforeAll as before, it } from "vitest";
import { collectErrors } from "./pages.mjs";
import {
	DESKTOP_VIEWPORT,
	findRecipe,
	loadCanonicalRecipes,
	MOBILE_VIEWPORT,
	normalizeText,
	openLibraryPage,
	openRecipePage,
	type StaticSite,
	startBrowser,
	startStaticSite,
	VITAMINS_LABEL,
	waitForLibraryReady,
	waitForRecipeReady,
} from "./recipes-helpers.ts";

const MEAL_ID = "greek-turkey-patties";
const SMOOTHIE_ID = "strawberry-avocado-smoothie";
const PRINT_ONLY_BOILERPLATE =
	/Before you start|Where your attention goes|First-cook checks|These recipes include household adaptations/u;
const PRINT_ERROR_TEXT = /print/iu;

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

async function readVisibleCookingTable(container: Locator): Promise<string[]> {
	return (
		await container
			.getByRole("table")
			.locator("tr:not(.reset-checks-row)")
			.allInnerTexts()
	).map(normalizeText);
}

it("recipe page Print recipe hides chrome, nutrition, photo, and pills, shows cooking table with paper checks, and restores on afterprint", async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const meal = findRecipe(recipes, MEAL_ID);

	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: MOBILE_VIEWPORT,
		reducedMotion: "reduce",
	});
	let printInvocations = 0;
	await context.exposeFunction("recordPrintInvocation", () => {
		printInvocations += 1;
	});
	await context.addInitScript(() => {
		window.print = () => {
			const record = Reflect.get(window, "recordPrintInvocation");
			if (typeof record === "function") record();
		};
	});
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
	try {
		await page.goto(`${site.origin}/recipes/${MEAL_ID}/`);
		await waitForRecipeReady(page);

		// Open mobile menu and vitamins disclosure so restoration is observable.
		await page.getByRole("button", { name: "Toggle mobile menu" }).click();
		assert.equal(await page.locator("#mobile-menu").isVisible(), true);
		const content = page.locator(".recipe-content");
		await content.getByRole("button", { name: VITAMINS_LABEL }).click();
		await content.locator(".nutrient-content").waitFor({ state: "visible" });

		await page
			.getByRole("button", { name: "Print recipe", exact: true })
			.click();
		await page.emulateMedia({ media: "print" });

		assert.equal(printInvocations, 1);
		assert.equal(await page.locator(".print-document").isVisible(), true);
		assert.equal(
			await content.locator(".flow-print-title").textContent(),
			meal.title,
		);
		assert.equal(await content.locator(".flow-print-title").isVisible(), true);
		assert.equal(await content.getByRole("table").isVisible(), true);
		assert.equal(
			await page.locator(".print-document .trn-ingredient").evaluateAll(
				(rows) =>
					rows.length > 0 &&
					rows.every((row) => {
						const box = row.querySelector(".paper-check");
						return (
							Boolean(box?.checkVisibility()) &&
							box !== null &&
							getComputedStyle(box).borderTopStyle === "solid" &&
							box.getBoundingClientRect().width > 0
						);
					}),
			),
			true,
		);
		assert.equal(
			await page
				.locator(
					".print-document button:visible:not(.nutrient-trigger):not(.nutrition-info)",
				)
				.count(),
			0,
		);
		assert.equal(await page.locator("#site-header").isHidden(), true);
		assert.equal(await page.locator("#mobile-menu").isHidden(), true);
		assert.equal(await page.locator(".breadcrumbs").isHidden(), true);
		assert.equal(await page.locator(".site-footer").isHidden(), true);
		assert.equal(await content.locator(".nutrition").isVisible(), false);
		assert.equal(await content.locator(".nutrient-content").isVisible(), false);
		assert.equal(await content.locator(".nutrition-pills").isVisible(), false);
		assert.equal(await content.locator(".recipe-photo").isVisible(), false);
		assert.equal(await content.locator(".detail-summary").isVisible(), false);

		await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
		await page.emulateMedia({ media: "screen" });

		assert.equal(await page.locator("#site-header").isVisible(), true);
		assert.equal(await page.locator("#mobile-menu").isVisible(), true);
		assert.equal(await page.locator(".recipe-detail").isVisible(), true);
		assert.equal(await content.locator(".nutrient-content").isVisible(), true);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("failed window.print() surfaces a user-facing error status and restores the page", async () => {
	assert.ok(site && browser);
	const session = await openRecipePage(
		browser,
		site.origin,
		`/recipes/${MEAL_ID}/`,
		{
			initScript: () => {
				window.print = () => {
					throw new Error("printing blocked");
				};
			},
		},
	);
	try {
		const { page, errors } = session;
		await page
			.getByRole("button", { name: "Print recipe", exact: true })
			.click();
		const status = page
			.locator(".recipe-detail > p[role=status]")
			.filter({ hasText: PRINT_ERROR_TEXT });
		await status.waitFor({ state: "visible" });

		assert.equal(
			await page.evaluate(() =>
				document.documentElement.getAttribute("data-recipe-print"),
			),
			null,
		);
		assert.equal(await page.locator(".recipe-detail").isVisible(), true);
		assert.ok(errors.length > 0, "failed print emits a diagnostic error");
	} finally {
		await session.close();
	}
});

it("library card Print recipe matches the recipe page cooking copy for meals and smoothies", {
	timeout: 90_000,
}, async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const context = await browser.newContext({
		viewport: DESKTOP_VIEWPORT,
		reducedMotion: "reduce",
		serviceWorkers: "block",
	});
	await context.addInitScript(() => {
		window.print = () => {
			/* Stub the native print dialog so assertions can inspect print media. */
		};
	});
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
	try {
		for (const id of [MEAL_ID, SMOOTHIE_ID]) {
			const recipe = findRecipe(recipes, id);
			// biome-ignore lint/performance/noAwaitInLoops: each recipe compares its page print copy to its card print packet sequentially.
			await page.goto(`${site.origin}/recipes/${id}/?servings=6`);
			await waitForRecipeReady(page);
			await page
				.getByRole("button", { name: "Print recipe", exact: true })
				.click();
			await page.emulateMedia({ media: "print" });

			const pageDocument = page.locator(".print-document");
			const expectedTitle = normalizeText(
				await pageDocument.locator(".flow-print-title").textContent(),
			);
			const expectedFacts = normalizeText(
				await pageDocument.locator(".detail-facts").textContent(),
			);
			const expectedRows = await readVisibleCookingTable(pageDocument);
			assert.equal(expectedTitle, recipe.title);
			assert.ok(expectedRows.length > 0);
			assert.equal(await pageDocument.locator(".nutrition").isVisible(), false);
			assert.equal(
				await pageDocument.locator(".nutrition-pills").isVisible(),
				false,
			);

			await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
			await page.emulateMedia({ media: "screen" });

			const collection = recipe.type === "smoothie" ? "smoothies" : "meals";
			await page.goto(`${site.origin}/recipes/${collection}/`);
			await waitForLibraryReady(page);
			await page
				.getByRole("combobox", { name: "Servings", exact: true })
				.selectOption("6");
			await page
				.getByRole("searchbox", { name: "Search recipes" })
				.fill(recipe.title);
			const card = page.locator(".recipe-card").filter({
				has: page.getByRole("link", { name: recipe.title, exact: true }),
			});
			await card
				.getByRole("button", { name: "Print recipe", exact: true })
				.click();

			await page
				.locator(".print-output .print-document")
				.waitFor({ state: "attached" });
			await page.emulateMedia({ media: "print" });
			const packet = page.getByRole("region", { name: "Printable recipe" });

			assert.equal(await packet.isVisible(), true);
			assert.equal(await packet.locator(".nutrition").isVisible(), false);
			assert.equal(await packet.locator(".nutrition-pills").isVisible(), false);
			assert.equal(
				normalizeText(await packet.locator(".flow-print-title").textContent()),
				expectedTitle,
			);
			assert.equal(
				normalizeText(await packet.locator(".detail-facts").textContent()),
				expectedFacts,
			);
			assert.deepEqual(await readVisibleCookingTable(packet), expectedRows);
			assert.doesNotMatch(
				(await packet.textContent()) ?? "",
				PRINT_ONLY_BOILERPLATE,
			);

			await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
			await page.emulateMedia({ media: "screen" });
		}
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("Print all smoothies renders every canonical smoothie cooking table and restores the library on afterprint", {
	timeout: 60_000,
}, async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const smoothies = recipes.filter((recipe) => recipe.type === "smoothie");
	assert.ok(smoothies.length > 1);

	let printInvocations = 0;
	const session = await openLibraryPage(
		browser,
		site.origin,
		"/recipes/smoothies/",
		{
			viewport: DESKTOP_VIEWPORT,
			initScript: () => {
				window.print = () => {
					const record = Reflect.get(window, "recordCollectionPrint");
					if (typeof record === "function") record();
				};
			},
		},
	);
	try {
		const { page, errors } = session;
		await page.exposeFunction("recordCollectionPrint", () => {
			printInvocations += 1;
		});

		await page
			.getByRole("combobox", { name: "Servings", exact: true })
			.selectOption("6");
		await page
			.getByRole("button", { name: "Print all smoothies", exact: true })
			.click();

		await page
			.locator(".print-output .print-document")
			.waitFor({ state: "attached" });
		await page.emulateMedia({ media: "print" });
		const packet = page.getByRole("region", { name: "Printable recipes" });

		assert.equal(printInvocations, 1);
		assert.equal(await packet.isVisible(), true);
		assert.equal(await page.locator(".library-controls").isVisible(), false);

		for (const smoothie of smoothies) {
			const article = packet.getByRole("article", {
				name: smoothie.title,
				exact: true,
			});
			// biome-ignore lint/performance/noAwaitInLoops: check each printed smoothie section in order.
			assert.equal(await article.isVisible(), true, smoothie.id);
			assert.equal(
				normalizeText(await article.locator(".flow-print-title").textContent()),
				smoothie.title,
			);
			assert.equal(await article.getByRole("table").isVisible(), true);
			assert.equal(await article.locator(".nutrition").isVisible(), false);
			assert.equal(
				await article.locator(".nutrition-pills").isVisible(),
				false,
			);
			assert.match(
				(await article.locator(".detail-facts").textContent()) ?? "",
				/6\s+servings/u,
			);
		}

		await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
		await page.emulateMedia({ media: "screen" });

		assert.equal(await page.locator(".library-controls").isVisible(), true);
		assert.equal(await page.locator(".recipe-card").count(), smoothies.length);
		assert.equal(await packet.count(), 0);
		assert.deepEqual(errors, []);
	} finally {
		await session.close();
	}
});
