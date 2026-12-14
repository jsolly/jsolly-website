import assert from "node:assert/strict";
import { collectErrors, stubOffOrigin } from "../browser.helpers.ts";
import { DIST } from "../built-site.helpers.ts";
import { it as suiteIt } from "../suite.helpers.ts";
import { nextReleaseIndexHtml } from "./shell-browser.helpers.ts";

const NEXT_SHA = "b".repeat(40);

const it = suiteIt.extend(
	"nextIndexHtml",
	{ scope: "file" },
	// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; this page has none.
	async ({}) => nextReleaseIndexHtml(DIST, NEXT_SHA),
);
it.override("siteHeaders", { "Cache-Control": "no-store" });

it("detects a new release, lets the visitor dismiss and reopen the notice, and reloads into the new release on request", async ({
	site,
	browser,
	nextIndexHtml,
}) => {
	let release: "A" | "B" = "A";
	const context = await browser.newContext({ serviceWorkers: "block" });
	try {
		await stubOffOrigin(context, site.origin);
		await context.route(`${site.origin}/release.json`, async (route) => {
			if (release === "A") {
				await route.continue();
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				headers: { "Cache-Control": "no-store" },
				body: JSON.stringify({ sha: NEXT_SHA }),
			});
		});
		await context.route(`${site.origin}/`, async (route) => {
			if (release === "A") {
				await route.continue();
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: "text/html; charset=utf-8",
				headers: { "Cache-Control": "no-store" },
				body: nextIndexHtml,
			});
		});
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
		await page.clock.install();
		const initialCheck = page.waitForResponse((response) =>
			response.url().endsWith("/release.json"),
		);
		await page.goto(`${site.origin}/`);
		await initialCheck;
		const notice = page.locator("#site-update-notice");
		assert.equal(await notice.isVisible(), false);

		release = "B";
		const nextCheck = page.waitForResponse((response) =>
			response.url().endsWith("/release.json"),
		);
		await page.clock.fastForward(6 * 60_000);
		await nextCheck;
		await notice.waitFor({ state: "visible" });

		await page.getByRole("button", { name: "Later", exact: true }).click();
		await page
			.getByRole("button", { name: "Show update", exact: true })
			.waitFor({ state: "visible" });
		await page
			.getByRole("button", { name: "Show update", exact: true })
			.click();
		const reloadButton = page.getByRole("button", {
			name: "Update and reload",
			exact: true,
		});
		await reloadButton.waitFor({ state: "visible" });

		await Promise.all([page.waitForEvent("load"), reloadButton.click()]);
		assert.equal(
			await page.locator("#site-update-notice").getAttribute("data-release"),
			NEXT_SHA,
		);
		assert.equal(await notice.isVisible(), false);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});
