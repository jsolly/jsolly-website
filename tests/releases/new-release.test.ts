// A new release reaches a visitor who already has the site open: the site
// shows a notice, and the installed recipe app swaps in the new recipes once
// its open tabs close.
import assert from "node:assert/strict";
import { vi } from "vitest";
import { collectErrors, waitForHydration } from "../helpers/browser.ts";
import {
	checkForUpdate,
	controlled,
	inContext,
	installApp,
	it,
	LANDING,
	markerRelease,
	navigate,
	reopenedReleases,
	saveOffline,
	servedRelease,
	servingsSaved,
	storedReleases,
} from "../recipes/offline-app.helpers.ts";
import { SERVINGS_LABEL } from "../recipes/recipes.helpers.ts";
import {
	NEXT_SHA,
	nextReleaseCheck,
	openHomeBeforeRelease,
} from "./releases.helpers.ts";

const UPDATE_READY = "The updated app is ready";
const CHECK_FAILED = "Could not check the update.";
const RELOAD_CHECK_FAILED = "Site update reload check failed.";
const WORKER_REFUSED =
	"Recipe save failed in service worker. Error: Reload this recipe before saving its updated version.";

it("A visitor with the site open is told about a new release, can dismiss and reopen the notice, and can reload into it", async ({
	site,
	browser,
}) => {
	const { context, page, errors, deployNext } = await openHomeBeforeRelease(
		browser,
		site.origin,
	);
	try {
		const notice = page.locator("#site-update-notice");
		assert.equal(await notice.isVisible(), false);

		deployNext();
		await nextReleaseCheck(page);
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
		assert.equal(await notice.getAttribute("data-release"), NEXT_SHA);
		assert.equal(await notice.isVisible(), false);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("A visitor who goes offline before reloading into a new release is told the check failed and can reload once reconnected", async ({
	site,
	browser,
}) => {
	const { context, page, errors, deployNext } = await openHomeBeforeRelease(
		browser,
		site.origin,
	);
	try {
		const notice = page.locator("#site-update-notice");
		deployNext();
		await nextReleaseCheck(page);
		await notice.waitFor({ state: "visible" });
		const reloadButton = page.getByRole("button", {
			name: "Update and reload",
			exact: true,
		});

		await context.setOffline(true);
		await reloadButton.click();
		await notice
			.getByRole("status")
			.filter({ hasText: CHECK_FAILED })
			.waitFor({ state: "visible" });
		await reloadButton.waitFor({ state: "visible" });
		assert.equal(await reloadButton.isEnabled(), true);
		assert.notEqual(await notice.getAttribute("data-release"), NEXT_SHA);
		// The notice logs why its check failed; nothing else goes wrong.
		assert.deepEqual(
			errors.map((error) => error.split(" Error")[0]),
			[RELOAD_CHECK_FAILED],
		);

		await context.setOffline(false);
		await Promise.all([page.waitForEvent("load"), reloadButton.click()]);
		assert.equal(await notice.getAttribute("data-release"), NEXT_SHA);
		assert.equal(await notice.isVisible(), false);
	} finally {
		await context.close();
	}
});

it("A visitor with the recipe app open in two tabs gets the new recipes offline once both tabs close", {
	// Builds both releases, installs one, then waits for the browser to install the other: 13-19 s locally.
	timeout: 60_000,
}, async ({ pwa }) => {
	const { A, B } = pwa.releases;
	await pwa.deploy("A");
	await inContext(pwa, {}, async (context) => {
		const tabs = [await context.newPage(), await context.newPage()] as const;
		for (const page of tabs) {
			// biome-ignore lint/performance/noAwaitInLoops: open tabs sequentially.
			await installApp(pwa, page);
			assert.equal(await servedRelease(page), A.release);
		}
		// Outside the app's scope, so it holds no update back.
		const reopened = await context.newPage();
		await navigate(pwa, reopened, "/about/");
		assert.equal(await controlled(reopened), false);

		await pwa.deploy("B");
		await checkForUpdate(pwa, context);
		for (const page of tabs) {
			// biome-ignore lint/performance/noAwaitInLoops: each tab announces the same download.
			await page
				.locator("#recipe-offline-status")
				.filter({ hasText: UPDATE_READY })
				.waitFor({ state: "visible" });
		}

		await context.setOffline(true);
		for (const page of tabs) {
			// biome-ignore lint/performance/noAwaitInLoops: reload tabs sequentially.
			await navigate(pwa, page);
			assert.equal(await servedRelease(page), A.release);
			assert.equal(await markerRelease(page), A.release);
		}

		const [first, last] = tabs;
		await first.close();
		assert.equal(await markerRelease(last), A.release);
		await last
			.getByRole("button", { name: "Update and reload" })
			.waitFor({ state: "visible" });
		await last.close();
		// The browser hands the app over once its last recipe tab closes. A tab
		// opened before then still gets the old snapshot and holds the handover
		// back until it closes, so the reader reopens the app until B serves it.
		await vi.waitFor(
			async () => {
				assert.deepEqual(await reopenedReleases(pwa, context), [
					B.release,
					B.release,
				]);
			},
			{ timeout: 30_000, interval: 100 },
		);
		await navigate(pwa, reopened, LANDING);
		assert.equal(await servedRelease(reopened), B.release);
		assert.equal(await markerRelease(reopened), B.release);
		await reopened
			.getByRole("combobox", { name: SERVINGS_LABEL })
			.selectOption("6");
		await servingsSaved(reopened, 6);
	});
});

it("A visitor who opens a recipe right after a new release is told to update before it saves offline, and it saves once they do", {
	// Builds both releases, installs one, then waits for the browser to install the other: past 30 s is possible on CI.
	timeout: 60_000,
}, async ({ pwa }) => {
	await pwa.deploy("A");
	await inContext(pwa, {}, async (context) => {
		const page = await context.newPage();
		await installApp(pwa, page);

		const { release } = await pwa.deploy("B");
		const errors = collectErrors(page);
		await navigate(pwa, page, "/recipes/lemon-salmon-and-asparagus/");
		assert.equal(await servedRelease(page), release);
		const save = page.locator(".recipe-offline-feedback");
		await save
			.getByRole("status")
			.filter({
				hasText: "This version can be saved offline after an app update",
			})
			.waitFor({ state: "visible" });
		assert.equal(await save.getByRole("button").count(), 0);

		await page
			.locator("#recipe-offline-status")
			.filter({ hasText: UPDATE_READY })
			.waitFor({ state: "visible" });
		await Promise.all([
			page.waitForEvent("load"),
			page.getByRole("button", { name: "Update and reload" }).click(),
		]);
		await save
			.getByRole("status")
			.filter({ hasText: "Available offline" })
			.waitFor({ state: "visible", timeout: 30_000 });
		// The earlier worker logs its refusal; the page reports no failure.
		assert.deepEqual(
			errors.filter((error) => !error.startsWith(WORKER_REFUSED)),
			[],
		);
	});
});

it("A visitor who keeps updating the recipe app stores only the current and previous release, and still opens a recipe saved two releases ago offline", {
	// Builds three releases, installs one and updates twice: past 30 s is possible on CI.
	timeout: 60_000,
}, async ({ pwa }) => {
	const saved = "lemon-salmon-and-asparagus";
	const first = await pwa.deploy("A");
	await inContext(pwa, {}, async (context) => {
		const page = await context.newPage();
		await installApp(pwa, page);
		await saveOffline(pwa, page, saved);
		await navigate(pwa, page, LANDING);
		const [oldest] = await storedReleases(page);
		assert.ok(oldest);

		for (const deployment of ["B", "C"] as const) {
			// biome-ignore lint/performance/noAwaitInLoops: each release replaces the one before it.
			const { release } = await pwa.deploy(deployment);
			await checkForUpdate(pwa, context);
			const update = page.getByRole("button", { name: "Update and reload" });
			await update.waitFor({ state: "visible" });
			await Promise.all([page.waitForEvent("load"), update.click()]);
			await waitForHydration(page);
			assert.equal(await servedRelease(page), release);
			const stored = await storedReleases(page);
			assert.equal(stored.length, 2);
			assert.equal(stored.includes(oldest), deployment === "B");
		}

		await context.setOffline(true);
		await navigate(pwa, page, `/recipes/${saved}/`);
		assert.equal(await servedRelease(page), first.release);
		await page.locator(".recipe-detail .trn-table").waitFor();
	});
});
