// The recipe app's pages as a reader's browser meets them in a deployment of
// tests/recipes/offline-app-deployments.helpers.ts: opening and reloading them, installing the
// worker, saving recipes offline, finding updates, and reading which release
// served a page and which a subresource.
import type { BrowserContext, BrowserContextOptions, Page } from "playwright";
import { vi } from "vitest";
import { fieldsOf } from "../../src/lib/guards.ts";
import { waitForHydration } from "../browser.helpers.ts";
import {
	MARKERS,
	type RecipePwaFixture,
} from "./offline-app-deployments.helpers.ts";

export const LANDING = "/recipes/";
export const WORKER = "/recipes/service-worker.js";
const SAVED = "Opened recipes can be saved for offline use.";

/** The address of `path` on the deployment's origin. */
export const pwaUrl = (pwa: RecipePwaFixture, path: string) =>
	`${pwa.origin}${path}`;

/** Loads `path`, or reloads the page without one, and waits for its islands to hydrate. */
export async function navigate(
	pwa: RecipePwaFixture,
	page: Page,
	path?: string,
): Promise<void> {
	if (path === undefined) await page.reload();
	else await page.goto(pwaUrl(pwa, path));
	await waitForHydration(page);
}

export const statusText = (page: Page, text: string) =>
	page.getByText(text, { exact: false }).waitFor({ state: "attached" });

/** The release the page's document was built at. */
export const servedRelease = (page: Page) =>
	page.locator("#site-update-notice").getAttribute("data-release");

/** The release named by the marker a fetch from the page receives. */
export async function markerRelease(page: Page): Promise<unknown> {
	const marker = await page.evaluate(
		async (path): Promise<unknown> => (await fetch(path)).json(),
		MARKERS.json,
	);
	const { release } = fieldsOf(marker);
	return release;
}

export const statuses = (page: Page, paths: readonly string[]) =>
	page.evaluate(
		(urls) => Promise.all(urls.map(async (path) => (await fetch(path)).status)),
		paths,
	);

export const controlled = (page: Page) =>
	page.evaluate(() => navigator.serviceWorker.controller !== null);

/** Opens the landing page and waits until the installed worker controls it. */
export async function installApp(
	pwa: RecipePwaFixture,
	page: Page,
): Promise<void> {
	await navigate(pwa, page, LANDING);
	await statusText(page, SAVED);
	await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

/** Opens recipe `id` and waits until its status confirms the offline save. */
export async function saveOffline(
	pwa: RecipePwaFixture,
	page: Page,
	id: string,
): Promise<void> {
	await navigate(pwa, page, `/recipes/${id}/`);
	await page
		.getByRole("status")
		.filter({ hasText: "Available offline" })
		.waitFor({ state: "visible", timeout: 30_000 });
}

/**
 * Opens a page inside the app's scope in another tab, which makes the browser
 * check the deployed worker script for an update, and waits until the origin
 * has answered that check.
 */
export async function checkForUpdate(
	pwa: RecipePwaFixture,
	context: BrowserContext,
): Promise<void> {
	const seen = pwa.requests.length;
	const probe = await context.newPage();
	try {
		await navigate(pwa, probe, LANDING);
		await vi.waitFor(
			() => {
				if (
					!pwa.requests
						.slice(seen)
						.some(({ url: served }) => served === pwaUrl(pwa, WORKER))
				)
					throw new Error("The browser has not checked the worker script yet");
			},
			{ timeout: 30_000, interval: 100 },
		);
	} finally {
		await probe.close();
	}
}

/**
 * Opens the app in a new tab and closes it again; resolves the releases that
 * tab saw: its document's, then its marker's.
 */
export async function reopenedReleases(
	pwa: RecipePwaFixture,
	context: BrowserContext,
): Promise<readonly [unknown, unknown]> {
	const tab = await context.newPage();
	try {
		await navigate(pwa, tab, LANDING);
		return [await servedRelease(tab), await markerRelease(tab)];
	} finally {
		await tab.close();
	}
}

/** Runs `scenario` in a fresh browser context, which it then closes. */
export async function inContext(
	pwa: RecipePwaFixture,
	options: BrowserContextOptions,
	scenario: (context: BrowserContext) => Promise<void>,
): Promise<void> {
	const context = await pwa.browser.newContext(options);
	try {
		await scenario(context);
	} finally {
		await context.close();
	}
}
