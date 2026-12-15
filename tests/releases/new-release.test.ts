// A new release reaches a visitor who already has the site open: the site
// shows a notice, and the installed recipe app swaps in the new recipes once
// its open tabs close.
import assert from "node:assert/strict";
import { vi } from "vitest";
import { DIST } from "../helpers/built-site.ts";
import {
	it as appIt,
	checkForUpdate,
	controlled,
	inContext,
	installApp,
	LANDING,
	markerRelease,
	navigate,
	reopenedReleases,
	servedRelease,
} from "../recipes/offline-app.helpers.ts";
import {
	nextReleaseCheck,
	nextReleaseIndexHtml,
	openHomeBeforeRelease,
} from "./releases.helpers.ts";

const NEXT_SHA = "b".repeat(40);
const SERVINGS = /^Servings/u;
const UPDATE_READY = "The updated app is ready";
const CHECK_FAILED = "Could not check the update.";
const RELOAD_CHECK_FAILED = "Site update reload check failed.";

const it = appIt.extend(
	"nextIndexHtml",
	{ scope: "file" },
	// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; this page has none.
	async ({}) => nextReleaseIndexHtml(DIST, NEXT_SHA),
);

it("A visitor with the site open is told about a new release, can dismiss and reopen the notice, and can reload into it", async ({
	site,
	browser,
	nextIndexHtml,
}) => {
	const { context, page, errors, deployNext } = await openHomeBeforeRelease(
		browser,
		site.origin,
		NEXT_SHA,
		nextIndexHtml,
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
	nextIndexHtml,
}) => {
	const { context, page, errors, deployNext } = await openHomeBeforeRelease(
		browser,
		site.origin,
		NEXT_SHA,
		nextIndexHtml,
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
	assert.notEqual(A.cache, B.cache);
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
		await reopened.getByRole("combobox", { name: SERVINGS }).selectOption("6");
	});
});
