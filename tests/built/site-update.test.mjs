import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterAll as after, beforeAll as before, it } from "vitest";
import { launchTestBrowser } from "../browser.mjs";
import { collectErrors, DIST, serveStatic, stubOffOrigin } from "./pages.mjs";

const NEXT_SHA = "b".repeat(40);
let originalSha;
let nextIndexHtml;
let site;
let browser;

before(async () => {
	originalSha = JSON.parse(await readFile(`${DIST}/release.json`, "utf8")).sha;
	nextIndexHtml = (await readFile(`${DIST}/index.html`, "utf8")).replaceAll(
		originalSha,
		NEXT_SHA,
	);
	site = await serveStatic(DIST, { "Cache-Control": "no-store" });
	browser = await launchTestBrowser();
});

after(async () => {
	await browser?.close();
	await site?.close();
});

it("detects a new release, lets the visitor dismiss/reopen, and reloads into the new release on request", async () => {
	let release = "A";
	const context = await browser.newContext({ serviceWorkers: "block" });
	try {
		await stubOffOrigin(context, site.origin);
		await context.route(`${site.origin}/release.json`, async (route) => {
			if (release === "A") return route.continue();
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				headers: { "Cache-Control": "no-store" },
				body: JSON.stringify({ sha: NEXT_SHA }),
			});
		});
		await context.route(`${site.origin}/`, async (route) => {
			if (release === "A") return route.continue();
			await route.fulfill({
				status: 200,
				contentType: "text/html; charset=utf-8",
				headers: { "Cache-Control": "no-store" },
				body: nextIndexHtml,
			});
		});
		const page = await context.newPage();
		const errors = collectErrors(page);
		await page.clock.install();
		const initialCheck = page.waitForResponse((response) =>
			response.url().endsWith("/release.json"),
		);
		await page.goto(`${site.origin}/`);
		await page.clock.runFor(100);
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
