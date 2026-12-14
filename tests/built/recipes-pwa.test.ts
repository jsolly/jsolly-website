import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { it, vi } from "vitest";
import { z } from "zod";
import { collectErrors, readBuilt } from "./pages.mjs";
import { type StaticSite, sortStrings } from "./recipes-helpers.ts";
import {
	browser,
	controlled,
	DATA_FILES,
	dataLabel,
	INSTRUCTIONS,
	LANDING,
	LEARN_MORE,
	MANIFEST_LINK,
	navigateHydrated,
	noUpdateWaiting,
	OFFLINE,
	RECIPE_PAGES,
	SAVED,
	SCOPE,
	SERVINGS,
	SHARED_RECIPE,
	serve,
	setupRecipePwaFixture,
	site,
	snapshotLabel,
	snapshots,
	statuses,
	statusText,
	WORKER,
} from "./recipes-pwa-fixture.mjs";

interface SnapshotRecord {
	cache: string;
	directory: string;
	urls: string[];
}

interface PwaRuntimeFixture {
	browser: Browser;
	site: StaticSite;
	snapshots: Record<"A" | "B" | "broken" | "maintenance", SnapshotRecord>;
}

const pwaFixture: PwaRuntimeFixture = {
	get browser(): Browser {
		return browser;
	},
	get site(): StaticSite {
		return site;
	},
	get snapshots(): Record<
		"A" | "B" | "broken" | "maintenance",
		SnapshotRecord
	> {
		return snapshots;
	},
};

setupRecipePwaFixture();

async function visitAndWaitForOfflineSave(
	page: Page,
	id: string,
): Promise<void> {
	await navigateHydrated(page, `${pwaFixture.site.origin}/recipes/${id}/`);
	await page
		.getByRole("status")
		.filter({ hasText: "Available offline" })
		.waitFor({ state: "visible", timeout: 30_000 });
}

it("Recipe PWA installs and visited cooking tools work offline", {
	timeout: 90_000,
}, async () => {
	await serve("A");
	const { urls } = pwaFixture.snapshots.A;
	assert.deepEqual(urls, sortStrings(urls));
	assert.ok(urls.includes(LANDING));
	assert.ok(urls.includes("/recipes/saved/"));
	assert.ok(
		!urls.some(
			(url) =>
				url.startsWith("/recipes/media/") ||
				url.startsWith("/recipes/data/packs/") ||
				url.startsWith("/recipes/data/summaries/") ||
				url.startsWith("/recipes/data/search/"),
		),
	);
	for (const path of RECIPE_PAGES.filter(
		(route: string) => ![LANDING, "/recipes/saved/"].includes(route),
	)) {
		assert.ok(!urls.includes(path), `${path} is not installed without a visit`);
	}
	assert.equal(urls.includes(WORKER), false);

	const fallbackStyles: string[] = await readBuilt(
		LANDING,
		(document: Document) =>
			[...document.querySelectorAll("noscript link[rel=stylesheet]")].map(
				(link) => link.getAttribute("href") ?? "",
			),
	);
	assert.ok(fallbackStyles.length > 0);
	for (const href of fallbackStyles) assert.ok(urls.includes(href));

	const context = await pwaFixture.browser.newContext({
		viewport: { width: 1280, height: 900 },
	});
	try {
		const page = await context.newPage();
		await page.addInitScript(() =>
			sessionStorage.setItem(
				"pwaNavigations",
				String(Number(sessionStorage.getItem("pwaNavigations") ?? 0) + 1),
			),
		);
		await navigateHydrated(page, `${pwaFixture.site.origin}${LANDING}`);
		await statusText(page, SAVED);
		await page.waitForFunction(() =>
			Boolean(navigator.serviceWorker.controller),
		);
		assert.equal(
			await page.evaluate(() => sessionStorage.getItem("pwaNavigations")),
			"1",
			"first install does not reload",
		);

		const metadata = await page.evaluate(async (selector) => {
			const link = document.querySelector(selector);
			const href = link instanceof HTMLLinkElement ? link.href : "";
			const manifest = await (await fetch(href)).json();
			const registration = await navigator.serviceWorker.getRegistration();
			return {
				manifest,
				scope: registration?.scope ?? "",
				script: registration?.active?.scriptURL ?? "",
			};
		}, MANIFEST_LINK);
		const manifest = z
			.object({
				id: z.string(),
				scope: z.string(),
				start_url: z.string(),
				display: z.string(),
				icons: z.array(z.object({ src: z.string() })),
			})
			.parse(metadata.manifest);
		assert.equal(manifest.id, SCOPE);
		assert.equal(manifest.scope, SCOPE);
		assert.equal(manifest.start_url, SCOPE);
		assert.equal(manifest.display, "standalone");
		assert.equal(metadata.scope, `${pwaFixture.site.origin}${SCOPE}`);
		assert.equal(metadata.script, `${pwaFixture.site.origin}${WORKER}`);
		assert.deepEqual(
			await statuses(
				page,
				manifest.icons.map(({ src }) => src),
			),
			[200, 200],
		);

		// Save recipes through real page visits rather than raw postMessage RPC.
		for (const id of ["lemon-salmon-and-asparagus", "shawarma-chicken-bowls"]) {
			// biome-ignore lint/performance/noAwaitInLoops: each visit completes its own atomic offline save.
			await visitAndWaitForOfflineSave(page, id);
		}

		// QUARANTINE(phase-2): RecipeLibrary.svelte reads saved recipes directly
		// through navigator.serviceWorker without an injectable storage seam, so
		// this proxy pauses LIST_SAVED_RECIPES to verify hydration before storage responds.
		await page.addInitScript(() => {
			if (location.pathname !== "/recipes/saved/") return;
			const originalPostMessage = ServiceWorker.prototype.postMessage;
			ServiceWorker.prototype.postMessage = new Proxy(originalPostMessage, {
				apply(target, worker, args) {
					const first = args[0];
					if (
						typeof first !== "object" ||
						first === null ||
						Reflect.get(first, "type") !== "LIST_SAVED_RECIPES"
					) {
						Reflect.apply(target, worker, args);
						return;
					}
					Reflect.set(window, "releaseSavedList", () => {
						ServiceWorker.prototype.postMessage = originalPostMessage;
						Reflect.apply(target, worker, args);
					});
				},
			});
		});

		await context.setOffline(true);
		await navigateHydrated(page, `${pwaFixture.site.origin}/recipes/saved/`);
		await page.locator(".meal-library[data-hydrated=true]").waitFor();
		await page.waitForFunction(
			() => typeof Reflect.get(window, "releaseSavedList") === "function",
		);
		assert.equal(
			await page.locator(".recipe-card").count(),
			0,
			"hydration can finish before the saved registry responds",
		);
		await page.evaluate(() => {
			const release = Reflect.get(window, "releaseSavedList");
			if (typeof release === "function") release();
		});

		const savedIds = ["lemon-salmon-and-asparagus", "shawarma-chicken-bowls"];
		await page.waitForFunction((expected) => {
			const actual = [
				...document.querySelectorAll(".recipe-card a.title-button"),
			]
				.map((link) => link.getAttribute("data-recipe-id") ?? "")
				.sort((left, right) => left.localeCompare(right));
			return JSON.stringify(actual) === JSON.stringify(expected);
		}, savedIds);
		assert.deepEqual(
			await page
				.locator(".recipe-card a.title-button")
				.evaluateAll((links) =>
					links
						.map((link) => link.getAttribute("data-recipe-id") ?? "")
						.sort((left, right) => left.localeCompare(right)),
				),
			savedIds,
			"offline view includes only the two opened recipes",
		);
		await statusText(page, OFFLINE);

		await navigateHydrated(page, `${pwaFixture.site.origin}${SHARED_RECIPE}`);
		await page.locator(".recipe-detail .reset-checks:visible").waitFor();
		assert.equal(
			await page.getByRole("combobox", { name: SERVINGS }).inputValue(),
			"8",
		);
		assert.ok(await page.locator(".recipe-detail .trn-table").count());
		await page.waitForFunction(() =>
			[...document.querySelectorAll(".recipe-detail img")].every(
				(image) =>
					image instanceof HTMLImageElement &&
					image.complete &&
					image.naturalWidth > 0,
			),
		);
		await page.getByRole("button", { name: LEARN_MORE, exact: true }).click();
		await page.locator(".method-dialog").waitFor();
		await page
			.getByRole("button", { name: "Close and continue recipe" })
			.click();

		const failed = await page.evaluate(() =>
			Promise.all(
				[
					"/blog/",
					`/recipes/meals/?${new URLSearchParams({ browse: "1", q: "salmon" })}`,
				].map((path) =>
					fetch(path).then(
						() => false,
						() => true,
					),
				),
			),
		);
		assert.deepEqual(
			failed,
			[true, true],
			"external pages and native form submissions need a connection",
		);

		await navigateHydrated(
			page,
			`${pwaFixture.site.origin}/recipes/smoothies/`,
		);
		assert.equal(
			new URL(page.url()).pathname,
			"/recipes/saved/",
			"unsaved collection navigations show saved recipes offline",
		);

		await context.setOffline(false);
		for (const path of ["/blog/", "/about/"]) {
			// biome-ignore lint/performance/noAwaitInLoops: verify each navigation's scope independently.
			await navigateHydrated(page, `${pwaFixture.site.origin}${path}`);
			assert.equal(await controlled(page), false);
		}
	} finally {
		await context.close();
	}
});

it("An installed worker serves offline HTML when the cached request has a different Accept header", {
	timeout: 90_000,
}, async () => {
	await serve("A");
	const context = await pwaFixture.browser.newContext({
		viewport: { width: 390, height: 844 },
	});
	const page = await context.newPage();
	try {
		await context.addCookies([
			{ name: "toolbar", value: "enabled", url: pwaFixture.site.origin },
		]);
		const landingUrl = `${pwaFixture.site.origin}${LANDING}`;
		const [snapshotRequest, navigation] = await Promise.all([
			context.waitForEvent(
				"request",
				(request) =>
					request.url() === landingUrl && Boolean(request.serviceWorker()),
			),
			page.waitForRequest(
				(request) =>
					request.isNavigationRequest() && request.url() === landingUrl,
			),
			navigateHydrated(page, landingUrl),
		]);
		assert.equal(await navigation.headerValue("cookie"), "toolbar=enabled");
		assert.equal(await snapshotRequest.headerValue("cookie"), null);
		await statusText(page, SAVED);
		await page.waitForFunction(() =>
			Boolean(navigator.serviceWorker.controller),
		);

		// QUARANTINE(phase-2): service-worker.js / pwa-build.mjs lack a Sans-I/O
		// cache adapter, so this test inspects and re-keys CacheStorage directly
		// to prove Vary: Accept HTML lookup does not rely on a bare URL match.
		const cacheState = await page.evaluate(
			async ({ cache, path }) => {
				const store = await caches.open(cache);
				const url = new URL(path, location.origin).href;
				const response = await store.match(
					new Request(url, { headers: { Accept: "text/html" } }),
				);
				if (!response) {
					throw new Error("Installed snapshot has no landing page");
				}
				const vary = response.headers.get("Vary");
				await store.delete(url);
				await store.put(
					new Request(url, { headers: { Accept: "text/html" } }),
					response,
				);
				return {
					vary,
					bareMatch: Boolean(await store.match(url)),
					htmlMatch: Boolean(
						await store.match(
							new Request(url, { headers: { Accept: "text/html" } }),
						),
					),
				};
			},
			{ cache: pwaFixture.snapshots.A.cache, path: LANDING },
		);
		assert.deepEqual(cacheState, {
			vary: "Accept",
			bareMatch: false,
			htmlMatch: true,
		});

		await context.setOffline(true);
		await navigateHydrated(page);
		await statusText(page, OFFLINE);
		assert.equal(await snapshotLabel(page), "A");
		await page.locator(".meal-library[data-hydrated=true]").waitFor();
		const servings = page.getByRole("combobox", { name: SERVINGS });
		await servings.selectOption("2");
		assert.equal(await page.locator(".recipe-card").count(), 0);
		assert.equal(await page.getByRole("alert").count(), 0);
		assert.equal(await servings.inputValue(), "2");
		assert.deepEqual(await statuses(page, DATA_FILES), [200, 200]);
	} finally {
		await context.close();
	}
});

it("Distinct snapshot update waits for both tabs, then serves new recipes offline", {
	timeout: 90_000,
}, async () => {
	assert.notEqual(pwaFixture.snapshots.A.cache, pwaFixture.snapshots.B.cache);
	await serve("A");
	const context = await pwaFixture.browser.newContext();
	try {
		const tabs: [Page, Page] = [
			await context.newPage(),
			await context.newPage(),
		];
		for (const page of tabs) {
			// biome-ignore lint/performance/noAwaitInLoops: open tabs sequentially.
			await navigateHydrated(page, `${pwaFixture.site.origin}${LANDING}`);
			await statusText(page, SAVED);
			await page.waitForFunction(() =>
				Boolean(navigator.serviceWorker.controller),
			);
			assert.equal(await snapshotLabel(page), "A");
		}

		// Observe activation from outside the worker's scope.
		const reopened = await context.newPage();
		await navigateHydrated(reopened, `${pwaFixture.site.origin}/about/`);
		assert.equal(await controlled(reopened), false);

		await serve("B");
		// QUARANTINE(phase-2): recipe-pwa-client.mjs lacks an injectable update
		// trigger seam, so trigger registration.update() directly.
		await tabs[0].evaluate(async () => {
			await (await navigator.serviceWorker.getRegistration())?.update();
		});
		await tabs[0]
			.locator("#recipe-offline-status")
			.filter({ hasText: "The updated app is ready" })
			.waitFor({ state: "visible" });

		await context.setOffline(true);
		for (const page of tabs) {
			// biome-ignore lint/performance/noAwaitInLoops: reload tabs sequentially.
			await navigateHydrated(page);
			assert.equal(await snapshotLabel(page), "A");
			assert.equal(await dataLabel(page), "A");
		}

		await tabs[0].close();
		// QUARANTINE(phase-2): Direct ServiceWorkerRegistration & CacheStorage
		// inspection while service-worker.js lacks a Sans-I/O lifecycle seam.
		assert.equal(
			await tabs[1].evaluate(
				async () =>
					(await navigator.serviceWorker.getRegistration())?.waiting?.state,
			),
			"installed",
		);
		assert.ok(
			(await tabs[1].evaluate(() => caches.keys())).includes(
				pwaFixture.snapshots.A.cache,
			),
		);
		await tabs[1].close();

		await vi.waitFor(
			async () => {
				const activated = await reopened.evaluate(async (cache) => {
					const registration =
						await navigator.serviceWorker.getRegistration("/recipes/");
					const keys = (await caches.keys()).filter(
						(key) => key !== "recipe-pages-pwa-ownership",
					);
					return (
						registration?.active?.state === "activated" &&
						!registration.waiting &&
						keys.includes(cache)
					);
				}, pwaFixture.snapshots.B.cache);
				assert.equal(activated, true);
			},
			{ timeout: 30_000, interval: 100 },
		);

		await navigateHydrated(reopened, `${pwaFixture.site.origin}${LANDING}`);
		assert.equal(await snapshotLabel(reopened), "B");
		assert.equal(await dataLabel(reopened), "B");
		assert.deepEqual(
			await reopened.evaluate(async () =>
				(await caches.keys()).filter(
					(key) => key !== "recipe-pages-pwa-ownership",
				),
			),
			[pwaFixture.snapshots.A.cache, pwaFixture.snapshots.B.cache],
		);
		await reopened.getByRole("combobox", { name: SERVINGS }).selectOption("6");
	} finally {
		await context.close();
	}
});

it("A maintenance deploy or a failed replacement keeps the previous offline snapshot, and the failed download reports failure", {
	timeout: 90_000,
}, async () => {
	await serve("A");
	const context = await pwaFixture.browser.newContext();
	try {
		const page = await context.newPage();
		// QUARANTINE(phase-2): recipe-pwa-client.mjs hardcodes its 60s focus
		// update cooldown against real time without an injectable clock seam.
		await page.clock.install();
		const consoleErrors: string[] = [];
		page.on("console", (message) => {
			if (message.type() === "error") consoleErrors.push(message.text());
		});

		await navigateHydrated(page, `${pwaFixture.site.origin}${LANDING}`);
		await statusText(page, SAVED);

		await serve("maintenance");
		// QUARANTINE(phase-2): Direct registration.update() and caches.keys()
		// inspection while recipe-pwa-client.mjs lacks injectable seams.
		assert.equal(
			await page.evaluate(async () => {
				const registration = await navigator.serviceWorker.getRegistration();
				if (!registration) return "missing";
				return registration.update().then(
					() => "updated",
					() => "rejected",
				);
			}),
			"rejected",
			"the update check against a maintenance deploy",
		);
		assert.equal(await controlled(page), true);
		assert.ok(
			(await page.evaluate(() => caches.keys())).includes(
				pwaFixture.snapshots.A.cache,
			),
			"snapshot A's cache survives the maintenance deploy",
		);

		await context.setOffline(true);
		await navigateHydrated(page);
		assert.equal(await snapshotLabel(page), "A");

		await context.setOffline(false);
		await navigateHydrated(page);
		// QUARANTINE(phase-2): Fast-forward fake clock past the 60s cooldown.
		await page.clock.fastForward(60_000);
		await page.evaluate(() => window.dispatchEvent(new Event("focus")));
		await statusText(page, "Could not check for recipe updates.");
		assert.equal(await dataLabel(page), "A");

		await serve("broken");
		// QUARANTINE(phase-2): Trigger broken replacement download directly.
		await page.evaluate(async () => {
			await (await navigator.serviceWorker.getRegistration())?.update();
		});
		await statusText(page, "Update download failed.");
		assert.ok(
			consoleErrors.some((text) =>
				text.includes("Recipe update download failed:"),
			),
			"a failed replacement emits an error-level diagnostic",
		);

		await context.setOffline(true);
		await statusText(page, "You are offline. Update download failed.");
		await navigateHydrated(page);
		await statusText(page, OFFLINE);
		assert.equal(await snapshotLabel(page), "A");
		assert.equal(await dataLabel(page), "A");
		await page.getByRole("combobox", { name: SERVINGS }).selectOption("2");
		assert.equal(await noUpdateWaiting(page), true);
	} finally {
		await context.close();
	}
});

it("Recipe library hydrates without errors when the browser blocks service workers", {
	timeout: 90_000,
}, async () => {
	await serve("A");
	const context = await pwaFixture.browser.newContext({
		serviceWorkers: "block",
	});
	try {
		const page = await context.newPage();
		const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
		await navigateHydrated(page, `${pwaFixture.site.origin}${LANDING}`);
		await page.locator(".meal-library[data-hydrated=true]").waitFor();
		assert.ok(
			(await page.locator(".meal-library .recipe-card:visible").count()) > 0,
			"the library shows recipe cards",
		);
		assert.equal(
			await page.locator("#recipe-offline-status").textContent(),
			INSTRUCTIONS,
		);
		assert.deepEqual(errors, [], "no console or page errors");
	} finally {
		await context.close();
	}
});

it("Failed first download does not claim offline readiness", {
	timeout: 90_000,
}, async () => {
	await serve("broken");
	const context = await pwaFixture.browser.newContext();
	try {
		const page = await context.newPage();
		await navigateHydrated(page, `${pwaFixture.site.origin}${LANDING}`);
		await statusText(page, "Recipes could not be saved offline.");
		assert.equal(await controlled(page), false);
	} finally {
		await context.close();
	}
});

it("Offline page requests select separate HTML and Markdown representations and preserve static downloads", {
	timeout: 90_000,
}, async () => {
	await serve("A");
	const markerMarkdownPath = DATA_FILES[1];
	assert.ok(markerMarkdownPath);
	const context = await pwaFixture.browser.newContext();
	try {
		const page = await context.newPage();
		await navigateHydrated(page, `${pwaFixture.site.origin}${LANDING}`);
		await statusText(page, SAVED);
		await page.waitForFunction(() =>
			Boolean(navigator.serviceWorker.controller),
		);

		// Save the recipe through a real page visit and visible status confirmation.
		await visitAndWaitForOfflineSave(page, "lemon-salmon-and-asparagus");

		await context.setOffline(true);
		const results = await page.evaluate((markerPath: string) => {
			const probes: Array<[string, string, string]> = [
				["/recipes/", "text/html", "GET"],
				["/recipes/", "text/markdown", "GET"],
				["/recipes/", "text/markdown", "HEAD"],
				["/recipes/", "application/json", "GET"],
				["/recipes/", "application/json", "HEAD"],
				["/recipes/lemon-salmon-and-asparagus.md", "text/html", "GET"],
				[
					"/recipes/lemon-salmon-and-asparagus/?servings=8",
					"text/markdown",
					"GET",
				],
				[markerPath, "application/json", "GET"],
			];
			return Promise.all(
				probes.map(async ([path, accept, method]) => {
					const response = await fetch(path, { method, headers: { accept } });
					return {
						status: response.status,
						type: response.headers.get("content-type") ?? "",
						vary: response.headers.get("vary") ?? "",
						body: await response.text(),
					};
				}),
			);
		}, markerMarkdownPath);

		const successProbes: Array<[number, string]> = [
			[0, "text/html"],
			[1, "text/markdown"],
			[2, "text/markdown"],
			[5, "text/markdown"],
			[6, "text/markdown"],
			[7, "text/markdown"],
		];
		for (const [index, expectedMime] of successProbes) {
			const item = results[index];
			assert.ok(item);
			assert.equal(item.status, 200, `response ${index} succeeds`);
			assert.equal(
				item.type.split(";")[0],
				expectedMime,
				`response ${index} MIME`,
			);
			assert.ok(
				item.vary
					.split(",")
					.map((value) => value.trim())
					.includes("Accept"),
				`response ${index} respects its cached Vary`,
			);
		}
		assert.ok(results[0]?.body.includes("<html"));
		assert.ok(results[1]?.body.includes("Keto meals & smoothies"));
		assert.equal(results[1]?.body.includes("<html"), false);
		assert.equal(results[2]?.body, "");
		assert.equal(results[3]?.status, 406);
		assert.equal(results[3]?.vary, "Accept");
		assert.equal(results[4]?.status, 406);
		assert.equal(results[4]?.vary, "Accept");
		assert.equal(results[4]?.body, "");
		assert.ok(results[5]?.body.includes("Lemon salmon and asparagus"));
		assert.equal(
			results[5]?.body,
			results[6]?.body,
			"query controls do not change the canonical Markdown",
		);
		assert.equal(
			results[7]?.status,
			200,
			"static marker accepts a rejected page Accept",
		);
		assert.equal(
			results[7]?.body,
			await readFile(
				join(pwaFixture.snapshots.A.directory, markerMarkdownPath),
				"utf8",
			),
			"static marker retains its exact built body",
		);
	} finally {
		await context.close();
	}
});
