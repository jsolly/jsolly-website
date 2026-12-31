import assert from "node:assert/strict";
import { describe } from "vitest";
import cookingTimes from "../../src/components/recipes/cooking-times.json" with {
	type: "json",
};
import { collectErrors } from "../helpers/browser.ts";
import { it, PHONE } from "../helpers/fixtures.ts";
import { openCookingTimesPage, openLibraryPage } from "./recipes.helpers.ts";

const LANDING = "/recipes/";
const COOKING_TIMES = "/recipes/cooking-times/";

const foodById = (id: string) => {
	const food = cookingTimes.foods.find((entry) => entry.id === id);
	if (!food) throw new Error(`Cooking-times food not found: ${id}`);
	return food;
};

const variantOf = (foodId: string, variantId: string) => {
	const variant = foodById(foodId).variants.find(
		(entry) => entry.id === variantId,
	);
	if (!variant) {
		throw new Error(`Cooking-times variant not found: ${foodId}/${variantId}`);
	}
	return variant;
};

describe("cooking times", () => {
	it("A visitor can open cooking times from the recipes page", async ({
		site,
		browser,
	}) => {
		const live = await openLibraryPage(browser, site.origin, LANDING, {
			viewport: PHONE,
		});
		try {
			const heading = live.page.getByRole("heading", {
				name: "Cooking times",
				exact: true,
			});
			await heading.waitFor();
			await live.page.getByRole("link", { name: "Open cooking times" }).click();
			await live.page.waitForURL(`**${COOKING_TIMES}`);
			await live.page
				.getByRole("heading", { name: "Cooking times", exact: true })
				.waitFor();
			assert.equal(
				await live.page.locator("h1").textContent(),
				"Cooking times",
			);
			assert.deepEqual(live.errors, []);
		} finally {
			await live.close();
		}
	});

	it("A visitor can search, filter and read tested and listed times", async ({
		site,
		browser,
	}) => {
		const live = await openCookingTimesPage(browser, site.origin, {
			viewport: PHONE,
		});
		try {
			const salmon = foodById("salmon");
			const portions = variantOf("salmon", "portions");
			const quinoa = foodById("quinoa");
			const asparagus = variantOf("asparagus", "default");
			assert.equal(portions.minutes, 13);
			assert.equal(quinoa.variants[0]?.minutes, 1);
			assert.equal(quinoa.waterRatio, "1-to-1");
			assert.equal(asparagus.status, "try");

			await live.page
				.getByRole("searchbox", { name: "Search foods" })
				.fill("salmon");
			await live.page.locator('[data-food="salmon"]').waitFor();
			assert.equal(await live.page.locator("[data-food]").count(), 1);
			assert.match(
				(await live.page.locator('[data-food="salmon"]').textContent()) ?? "",
				new RegExp(`${portions.minutes} min`, "u"),
			);
			assert.match(
				(await live.page.locator('[data-food="salmon"]').textContent()) ?? "",
				/Earlier tries: 18 and 16 min/u,
			);
			const pageText = (await live.page.locator("main").textContent()) ?? "";
			assert.doesNotMatch(
				pageText,
				/kitchen sheet|cooking sheet|Handwritten|crossed out|Boxed on the sheet|Soup/u,
			);

			await live.page.getByRole("searchbox", { name: "Search foods" }).fill("");
			await live.page.getByRole("button", { name: "Grains" }).click();
			await live.page.locator('[data-food="quinoa"]').waitFor();
			assert.equal(
				await live.page.locator('[data-food="chicken-wings"]').count(),
				0,
			);
			assert.match(
				(await live.page.locator('[data-food="quinoa"]').textContent()) ?? "",
				/Water 1-to-1/u,
			);
			assert.match(
				(await live.page.locator('[data-food="quinoa"]').textContent()) ?? "",
				/\b1 min\b/u,
			);

			await live.page.getByRole("button", { name: "All" }).click();
			await live.page
				.getByRole("searchbox", { name: "Search foods" })
				.fill("asparagus");
			assert.match(
				(await live.page.locator('[data-food="asparagus"]').textContent()) ??
					"",
				/Try 10 min/u,
			);
			assert.match(
				(await live.page.locator('[data-food="asparagus"]').textContent()) ??
					"",
				/Still testing/u,
			);
			assert.equal(salmon.name, "Salmon");
			assert.deepEqual(live.errors, []);
		} finally {
			await live.close();
		}
	});

	it("A visitor can subtract a vessel tare from a scale reading", async ({
		site,
		browser,
	}) => {
		const live = await openCookingTimesPage(browser, site.origin, {
			viewport: PHONE,
		});
		try {
			const pot = cookingTimes.tareWeights.find(
				(vessel) => vessel.id === "dark-pot",
			);
			if (!pot) throw new Error("Dark pot tare weight is missing");
			assert.equal(pot.grams, 800);
			await live.page.getByLabel("Scale reading (g)").fill("1250");
			await live.page
				.getByLabel("Vessel", { exact: true })
				.selectOption("dark-pot");
			await live.page
				.getByText(`Food in the dark pot: ${1250 - pot.grams} g.`)
				.waitFor();
			assert.deepEqual(live.errors, []);
		} finally {
			await live.close();
		}
	});

	it("A visitor without JavaScript can read the cooking times list", async ({
		site,
		browser,
	}) => {
		const context = await browser.newContext({
			serviceWorkers: "block",
			javaScriptEnabled: false,
			viewport: PHONE,
		});
		try {
			const page = await context.newPage();
			const errors = collectErrors(page);
			await page.goto(`${site.origin}${COOKING_TIMES}`);
			await page.getByRole("heading", { name: "Cooking times" }).waitFor();
			const quinoa = foodById("quinoa");
			assert.match(
				(await page.locator('[data-food="quinoa"]').textContent()) ?? "",
				new RegExp(`${quinoa.variants[0]?.minutes} min`, "u"),
			);
			assert.match(
				(await page.locator('[data-food="short-ribs"]').textContent()) ?? "",
				/Try cutting first/u,
			);
			assert.doesNotMatch(
				(await page.locator("main").textContent()) ?? "",
				/kitchen sheet|cooking sheet|Handwritten|crossed out|Soup/u,
			);
			assert.equal(
				await page.getByRole("searchbox", { name: "Search foods" }).count(),
				0,
			);
			assert.deepEqual(errors, []);
		} finally {
			await context.close();
		}
	});
});
