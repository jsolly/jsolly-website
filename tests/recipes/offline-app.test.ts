// The recipe app offline, driven only as a reader's browser drives it: it
// installs and the cooking tools work offline, an update waits until every
// recipe tab closes, a failed download keeps the previous snapshot or claims
// no readiness, and a maintenance deploy (no worker) leaves the installed app
// as it was. The browser finds updates the way it does for readers, on a
// navigation to a page inside the app's scope. A page's release shows which
// deployment served it; the release its marker names shows which served a
// subresource.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readBuilt } from "../helpers/built-site.ts";
import { DESKTOP, PHONE } from "../helpers/fixtures.ts";
import {
	controlled,
	inContext,
	installApp,
	it,
	LANDING,
	MARKERS,
	navigate,
	pwaUrl,
	saveOffline,
	servedRelease,
	statuses,
	statusText,
	WORKER,
} from "./offline-app.helpers.ts";
import { sortStrings } from "./recipes.helpers.ts";

const SAVED_PAGE = "/recipes/saved/";
// A meal and a smoothie the install scenario never opens.
const UNVISITED_MEAL = "/recipes/greek-turkey-patties/";
const UNVISITED_SMOOTHIE = "/recipes/strawberry-avocado-smoothie/";
// biome-ignore lint/security/noSecrets: a CSS selector, not credential material.
const MANIFEST_LINK = "link[rel=manifest]";
const SERVINGS = /^Servings/u;
const SHARED_RECIPE =
	"/recipes/shawarma-chicken-bowls/?servings=8&starch=shawarma-chicken-bowls:pita_one";
const LEARN_MORE = "Learn more about Tabular Recipe Notation";
const OFFLINE = "You are offline.";

const appManifest = z.object({
	id: z.string(),
	scope: z.string(),
	start_url: z.string(),
	display: z.string(),
	icons: z.array(z.object({ src: z.string() })),
});

it("A visitor can install the recipe app and use the recipes they opened while offline", {
	timeout: 90_000,
}, async ({ pwa }) => {
	await pwa.deploy("A");
	const { shell } = pwa.releases.A;
	assert.deepEqual(shell, sortStrings(shell));
	assert.ok(shell.includes(LANDING));
	assert.ok(shell.includes(SAVED_PAGE));
	assert.ok(
		!shell.some(
			(path) =>
				path.startsWith("/recipes/media/") ||
				path.startsWith("/recipes/data/packs/") ||
				path.startsWith("/recipes/data/summaries/") ||
				path.startsWith("/recipes/data/search/"),
		),
	);
	for (const path of [
		"/recipes/meals/",
		"/recipes/smoothies/",
		UNVISITED_MEAL,
		UNVISITED_SMOOTHIE,
	]) {
		assert.ok(
			!shell.includes(path),
			`${path} is not installed without a visit`,
		);
	}
	assert.equal(shell.includes(WORKER), false);

	const fallbackStyles = await readBuilt(LANDING, (document) =>
		[...document.querySelectorAll("noscript link[rel=stylesheet]")].map(
			(link) => link.getAttribute("href") ?? "",
		),
	);
	assert.ok(fallbackStyles.length > 0);
	for (const href of fallbackStyles) assert.ok(shell.includes(href), href);

	await inContext(pwa, { viewport: DESKTOP }, async (context) => {
		const page = await context.newPage();
		let loads = 0;
		page.on("load", () => {
			loads += 1;
		});
		await installApp(pwa, page);
		assert.equal(loads, 1, "a first install does not reload");

		const manifestHref = await page.locator(MANIFEST_LINK).getAttribute("href");
		assert.ok(manifestHref);
		const metadata = await page.evaluate(async (href) => {
			const manifest: unknown = await (await fetch(href)).json();
			const registration = await navigator.serviceWorker.getRegistration();
			return {
				manifest,
				scope: registration?.scope ?? "",
				script: registration?.active?.scriptURL ?? "",
			};
		}, manifestHref);
		const manifest = appManifest.parse(metadata.manifest);
		assert.equal(manifest.id, LANDING);
		assert.equal(manifest.scope, LANDING);
		assert.equal(manifest.start_url, LANDING);
		assert.equal(manifest.display, "standalone");
		assert.equal(metadata.scope, pwaUrl(pwa, LANDING));
		assert.equal(metadata.script, pwaUrl(pwa, WORKER));
		assert.deepEqual(
			await statuses(
				page,
				manifest.icons.map(({ src }) => src),
			),
			[200, 200],
		);

		const savedIds = ["lemon-salmon-and-asparagus", "shawarma-chicken-bowls"];
		for (const id of savedIds) {
			// biome-ignore lint/performance/noAwaitInLoops: each visit completes its own atomic offline save.
			await saveOffline(pwa, page, id);
		}

		await context.setOffline(true);
		await navigate(pwa, page, SAVED_PAGE);
		await page.locator(".meal-library[data-hydrated=true]").waitFor();
		await page.locator('#meal-results[aria-busy="false"]').waitFor();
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

		await navigate(pwa, page, SHARED_RECIPE);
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

		await navigate(pwa, page, "/recipes/smoothies/");
		assert.equal(
			new URL(page.url()).pathname,
			SAVED_PAGE,
			"unsaved collection navigations show saved recipes offline",
		);

		await context.setOffline(false);
		for (const path of ["/blog/", "/about/"]) {
			// biome-ignore lint/performance/noAwaitInLoops: verify each navigation's scope independently.
			await navigate(pwa, page, path);
			assert.equal(await controlled(page), false);
		}
	});
});

it("A visitor offline still gets a saved recipe page when the browser asks for it differently than when it was saved", {
	timeout: 90_000,
}, async ({ pwa }) => {
	const { A } = pwa.releases;
	await pwa.deploy("A");
	await inContext(pwa, { viewport: PHONE }, async (context) => {
		const page = await context.newPage();
		await context.addCookies([
			{ name: "toolbar", value: "enabled", url: pwa.origin },
		]);
		const landing = pwaUrl(pwa, LANDING);
		const [installRequest, navigation] = await Promise.all([
			context.waitForEvent(
				"request",
				(request) =>
					request.url() === landing && request.serviceWorker() !== null,
			),
			page.waitForRequest(
				(request) => request.isNavigationRequest() && request.url() === landing,
			),
			installApp(pwa, page),
		]);
		assert.equal(await navigation.headerValue("cookie"), "toolbar=enabled");
		assert.equal(await installRequest.headerValue("cookie"), null);
		const installed = await installRequest.response();
		assert.ok(installed);
		assert.equal(await installed.headerValue("vary"), "Accept");
		assert.notEqual(
			await installRequest.headerValue("accept"),
			await navigation.headerValue("accept"),
		);

		await context.setOffline(true);
		await navigate(pwa, page);
		await statusText(page, OFFLINE);
		assert.equal(await servedRelease(page), A.release);
		await page.locator(".meal-library[data-hydrated=true]").waitFor();
		const servings = page.getByRole("combobox", { name: SERVINGS });
		await servings.selectOption("2");
		assert.equal(await page.locator(".recipe-card").count(), 0);
		assert.equal(await page.getByRole("alert").count(), 0);
		assert.equal(await servings.inputValue(), "2");
		assert.deepEqual(await statuses(page, Object.values(MARKERS)), [200, 200]);
	});
});

it("An agent using the recipe app offline gets HTML or Markdown as it asks, and static downloads unchanged", {
	timeout: 90_000,
}, async ({ pwa }) => {
	const { A } = pwa.releases;
	await pwa.deploy("A");
	await inContext(pwa, {}, async (context) => {
		const page = await context.newPage();
		await installApp(pwa, page);
		await saveOffline(pwa, page, "lemon-salmon-and-asparagus");

		await context.setOffline(true);
		const results = await page.evaluate((markerPath) => {
			const probes: [path: string, accept: string, method: string][] = [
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
		}, MARKERS.markdown);

		// Pages negotiate by Accept; the static marker is a plain file.
		const successProbes: [index: number, mime: string, negotiated: boolean][] =
			[
				[0, "text/html", true],
				[1, "text/markdown", true],
				[2, "text/markdown", true],
				[5, "text/markdown", true],
				[6, "text/markdown", true],
				[7, "text/markdown", false],
			];
		for (const [index, expectedMime, negotiated] of successProbes) {
			const item = results[index];
			assert.ok(item);
			assert.equal(item.status, 200, `response ${index} succeeds`);
			assert.equal(
				item.type.split(";")[0],
				expectedMime,
				`response ${index} MIME`,
			);
			assert.equal(
				item.vary
					.split(",")
					.map((value) => value.trim())
					.includes("Accept"),
				negotiated,
				`response ${index} keeps the Vary it was cached with`,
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
			await readFile(join(A.directory, MARKERS.markdown), "utf8"),
			"static marker retains its exact built body",
		);
	});
});
