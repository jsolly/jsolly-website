// Readers for a recipe page: its detail as the no-JavaScript and hydrated
// renders show it, and what its Share control shows.
import type { Browser, Locator, Page } from "playwright";
import {
	findRecipe,
	loadCanonicalRecipes,
	normalizeText,
} from "../canonical-recipes.helpers.ts";
import { openRecipePage, VITAMINS_LABEL } from "../recipes-browser.helpers.ts";
import { DESKTOP } from "../suite.helpers.ts";

// biome-ignore lint/security/noSecrets: CSS selector, not credential material.
export const NATIVE_CHECKBOX = 'input[type="checkbox"]';
const NON_EMPTY = /\S/u;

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

export async function collectDetailParityAndControls(
	browser: Browser,
	origin: string,
	id: string,
) {
	const { recipes } = await loadCanonicalRecipes();
	const recipe = findRecipe(recipes, id);

	const plain = await openRecipePage(browser, origin, `/recipes/${id}/`, {
		javaScriptEnabled: false,
		viewport: DESKTOP,
	});
	const live = await openRecipePage(browser, origin, `/recipes/${id}/`, {
		viewport: DESKTOP,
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

/**
 * Presses a recipe page's "Share this recipe" and reads what it then shows:
 * the status message, with the link it offers by its URL left out, and the
 * links it offers.
 */
export const readShare = async (page: Page) => {
	const share = page.locator(".recipe-share");
	await share.getByRole("button", { name: "Share this recipe" }).click();
	const status = share.getByRole("status");
	await status.filter({ hasText: NON_EMPTY }).waitFor();
	const links = await share
		.getByRole("link")
		.evaluateAll((anchors) =>
			anchors.map((anchor) =>
				anchor instanceof HTMLAnchorElement ? anchor.href : "",
			),
		);
	// The status reads its message, then shows the link it offers by its URL.
	const text = (await status.textContent()) ?? "";
	return {
		message: normalizeText(
			links.reduce((rest, link) => rest.replace(link, ""), text),
		),
		links,
	};
};
