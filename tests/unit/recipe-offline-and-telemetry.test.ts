import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { z } from "zod";
import { buildRecipePwa } from "../../build/recipes/pwa-build.mjs";
import {
	PWA_FILES_PATH,
	PWA_NAME,
	PWA_THEME_COLOR,
	RECIPES_PATH,
} from "../../src/components/recipes/constants.ts";
import { loadRecipeLibrary } from "../../src/components/recipes/recipe-data.server.ts";
import {
	classifyRegistrationFailure,
	readRegistrationCause,
	registrationCauseMessage,
} from "../../src/components/recipes/recipe-registration-report.ts";
import { savedVersionResponse } from "../../src/components/recipes/saved-version-notice.ts";
import {
	drift,
	generate,
	main as syncMain,
} from "../../src/components/recipes/tools/sync-assistant-data.ts";
import { memoryCli } from "../support/fake-cli.ts";

const data = loadRecipeLibrary();
const PUBLIC_ROOT = fileURLToPath(new URL("../../public", import.meta.url));
const CHROME_PREFIX =
	"Failed to register a ServiceWorker for scope ('https://www.jsolly.com/recipes/') with script ('https://www.jsolly.com/recipes/service-worker.js'): ";
const ONLINE = { online: true, userAgent: "Mozilla/5.0" };

function namedError(name: string, message: string): Error {
	const error = new Error(message);
	error.name = name;
	return error;
}

// A recipe's offline manifest as the PWA build writes it: the fields these
// tests read, each asset as its path and the digest of its bytes.
const offlineManifest = z.object({
	image: z.string().optional(),
	imagePaths: z.array(z.string()),
	assets: z.array(
		z.tuple([z.string(), z.object({ sha256: z.string(), size: z.number() })]),
	),
});

function readOfflineManifest(root: string, id: string) {
	return offlineManifest.parse(
		JSON.parse(
			readFileSync(join(root, `recipes/data/offline/${id}.json`), "utf8"),
		),
	);
}

function writeTree(root: string, files: Record<string, string>) {
	for (const [relativePath, contents] of Object.entries(files)) {
		const target = join(root, relativePath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, contents);
	}
}

describe("recipe PWA build, saved-version notices, and assistant downloads", () => {
	it("builds shell and per-recipe offline manifests, refreshes shared digests deterministically, and enforces deployment pins", async () => {
		const release = "a".repeat(40);
		const manifestRoot = mkdtempSync(join(tmpdir(), "recipe-pwa-build-"));
		try {
			const files: Record<string, string> = {
				"release.json": JSON.stringify({ sha: release }),
				"recipes/pwa/manifest.webmanifest": "{}",
				"recipes/index.html": `<!doctype html><html><head>
<link rel="MANIFEST" href="/recipes/pwa/manifest.webmanifest">
<link rel="ALTERNATE" type="TEXT/MARKDOWN" href="/recipes/index.md">
<link rel="alternate" type="text/html" href="/not-a-resource.html">
<noscript><link rel="STYLESHEET" href="/fallback.css"></noscript>
<script type="module" src="/_astro/entry.js"></script>
<link rel="modulepreload" href="/_astro/preload.js">
<link rel="icon" href="/icon.svg"><link rel="apple-touch-icon" href="/touch.svg">
<link rel="stylesheet" href="/ignored-query.css?v=1">
</head><body>
<astro-island component-url="/_astro/component.js" renderer-url="/_astro/renderer.js"></astro-island>
<img src="/thumb.svg" srcset="/small.svg 1x, /big.svg 2x"><source srcset="/wide.svg 2x">
<img src="" href="/missing-fallback.svg"><img src="https://example.invalid/remote.svg">
<template><img src="/missing-template.svg"><astro-island component-url="/missing-template.js"></astro-island></template>
<a href="/not-a-resource/">Navigation</a></body></html>`,
				"recipes/index.md": "# Recipes\n",
				"recipes/all/index.html": "<h1>All keto recipes</h1>",
				"recipes/carrot-cake/index.html":
					"<h1>Carrot cake retirement notice</h1>",
				"recipes/carrot-cake.md": "# Carrot cake retirement notice\n",
				"recipes/test-recipe/index.html": `<!doctype html><html><body>
<img src="/recipes/media/photo.svg" srcset="/recipes/media/small.svg 1x, /recipes/media/large.svg 2x">
<astro-island component-url="/_astro/component.js" renderer-url="/_astro/renderer.js"></astro-island>
</body></html>`,
				"recipes/data/packs/test-recipe.json": JSON.stringify({
					releaseId: release,
					recipe: { id: "test-recipe" },
				}),
				"_astro/entry.js":
					'const telemetry = "/_vercel/speed-insights/script.js"; export { telemetry };',
				"_astro/preload.js": "export {};",
				"_astro/component.js": "export {};",
				"_astro/renderer.js": "export {};",
				"fallback.css": "body { color: black; }",
			};
			for (const svg of [
				"icon.svg",
				"touch.svg",
				"thumb.svg",
				"small.svg",
				"big.svg",
				"wide.svg",
				"recipes/media/photo.svg",
				"recipes/media/small.svg",
				"recipes/media/large.svg",
			]) {
				files[svg] = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
			}
			writeTree(manifestRoot, files);

			const { urls } = await buildRecipePwa(manifestRoot);
			assert.deepEqual(urls, [
				"/_astro/component.js",
				"/_astro/entry.js",
				"/_astro/preload.js",
				"/_astro/renderer.js",
				"/big.svg",
				"/fallback.css",
				"/icon.svg",
				"/recipes/",
				"/recipes/index.md",
				"/recipes/pwa/manifest.webmanifest",
				"/small.svg",
				"/thumb.svg",
				"/touch.svg",
				"/wide.svg",
			]);
			assert.equal(
				existsSync(join(manifestRoot, "recipes/data/offline/all.json")),
				false,
			);
			assert.equal(
				existsSync(join(manifestRoot, "recipes/data/offline/carrot-cake.json")),
				false,
			);
			const recipeManifest = readOfflineManifest(manifestRoot, "test-recipe");
			assert.equal(recipeManifest.image, "/recipes/media/photo.svg");
			assert.deepEqual(recipeManifest.imagePaths, [
				"/recipes/media/photo.svg",
				"/recipes/media/small.svg",
				"/recipes/media/large.svg",
			]);
			assert.deepEqual(
				recipeManifest.assets.map(([file]) => file),
				[
					"/_astro/component.js",
					"/_astro/entry.js",
					"/_astro/preload.js",
					"/_astro/renderer.js",
					"/recipes/data/packs/test-recipe.json",
					"/recipes/media/photo.svg",
					"/recipes/test-recipe/",
				],
			);
		} finally {
			rmSync(manifestRoot, { recursive: true, force: true });
		}

		// Determinism and digest invalidation on rebuild.
		const rebuildRoot = mkdtempSync(join(tmpdir(), "recipe-pwa-rebuild-"));
		try {
			const rebuildFiles: Record<string, string> = {
				"release.json": JSON.stringify({ sha: release }),
				"recipes/index.html":
					'<link rel="manifest" href="/recipes/pwa/manifest.webmanifest">',
				"recipes/pwa/manifest.webmanifest": "{}",
				"shared.css": "body { color: black; }",
				"one.js": 'export const recipe = "one";',
				"two.js": 'export const recipe = "two";',
			};
			for (const id of ["one", "two"]) {
				rebuildFiles[`recipes/${id}/index.html`] =
					`<link rel="stylesheet" href="/shared.css"><script src="/${id}.js"></script>`;
				rebuildFiles[`recipes/data/packs/${id}.json`] = JSON.stringify({
					releaseId: release,
					recipe: { id },
				});
			}
			writeTree(rebuildRoot, rebuildFiles);

			const first = await buildRecipePwa(rebuildRoot);
			const firstWorker = readFileSync(
				join(rebuildRoot, "recipes/service-worker.js"),
				"utf8",
			);
			await buildRecipePwa(rebuildRoot);
			assert.equal(
				readFileSync(join(rebuildRoot, "recipes/service-worker.js"), "utf8"),
				firstWorker,
			);
			const originalSharedDigest = new Map(
				readOfflineManifest(rebuildRoot, "one").assets,
			).get("/shared.css");
			writeFileSync(
				join(rebuildRoot, "shared.css"),
				"body { color: rebeccapurple; }",
			);
			const second = await buildRecipePwa(rebuildRoot);
			assert.notEqual(first.cache, second.cache);
			for (const [id, other] of [
				["one", "two"],
				["two", "one"],
			] as const) {
				const assets = new Map(readOfflineManifest(rebuildRoot, id).assets);
				assert.notDeepEqual(assets.get("/shared.css"), originalSharedDigest);
				assert.ok(assets.has(`/${id}.js`));
				assert.equal(assets.has(`/${other}.js`), false);
			}
			assert.deepEqual(
				new Map(readOfflineManifest(rebuildRoot, "one").assets).get(
					"/shared.css",
				),
				new Map(readOfflineManifest(rebuildRoot, "two").assets).get(
					"/shared.css",
				),
			);
			rmSync(join(rebuildRoot, "shared.css"));
			await assert.rejects(buildRecipePwa(rebuildRoot), { code: "ENOENT" });
		} finally {
			rmSync(rebuildRoot, { recursive: true, force: true });
		}

		// ?dpl= pinned assets, transitive modules, fonts, lazy chunks, and pin mismatch rejection.
		const pinnedRoot = mkdtempSync(join(tmpdir(), "recipe-pwa-pinned-"));
		const deploymentId = "dpl_fixture_A";
		try {
			writeTree(pinnedRoot, {
				"release.json": JSON.stringify({ sha: release }),
				"recipes/pwa/manifest.webmanifest": "{}",
				"recipes/index.html": `<link rel="manifest" href="/recipes/pwa/manifest.webmanifest"><link rel="stylesheet" href="/_astro/styles.css?dpl=${deploymentId}"><script type="module" src="/_astro/entry.js?dpl=${deploymentId}"></script><link rel="stylesheet" href="/_astro/missing.css?v=1">`,
				"recipes/test-recipe/index.html": `<astro-island component-url="/_astro/entry.js?dpl=${deploymentId}" renderer-url="/_astro/shared.js?dpl=${deploymentId}"></astro-island>`,
				"recipes/data/packs/test-recipe.json": "{}",
				"_astro/entry.js": `import './shared.js?dpl=${deploymentId}'; export const later = () => import(\`./lazy.js?dpl=${deploymentId}\`);`,
				"_astro/shared.js": "export const value = 1;",
				"_astro/lazy.js": "export const later = 2;",
				"_astro/styles.css": `:root{--tw-content:""}@font-face{font-family:Fixture;src:url(/_astro/font.abc.woff2?dpl=${deploymentId})format("woff2")}`,
				"_astro/font.abc.woff2": "fixture-font-bytes",
			});

			const { urls } = await buildRecipePwa(pinnedRoot, { deploymentId });
			for (const asset of [
				"entry.js",
				"shared.js",
				"styles.css",
				"font.abc.woff2",
			]) {
				assert.ok(urls.includes(`/_astro/${asset}`), asset);
			}
			assert.equal(urls.includes("/_astro/lazy.js"), false);
			const pinnedManifest = readOfflineManifest(pinnedRoot, "test-recipe");
			assert.ok(
				pinnedManifest.assets.some(
					([assetPath]) => assetPath === "/_astro/lazy.js",
				),
			);
			assert.ok(
				pinnedManifest.assets.every(([assetPath]) => !assetPath.includes("?")),
			);
			writeFileSync(
				join(pinnedRoot, "_astro/shared.js"),
				"export const value = 3;",
			);
			await buildRecipePwa(pinnedRoot, { deploymentId });
			const updatedManifest = readOfflineManifest(pinnedRoot, "test-recipe");
			assert.notDeepEqual(
				new Map(updatedManifest.assets).get("/_astro/shared.js"),
				new Map(pinnedManifest.assets).get("/_astro/shared.js"),
			);
		} finally {
			rmSync(pinnedRoot, { recursive: true, force: true });
		}

		const wrongPinRoot = mkdtempSync(join(tmpdir(), "recipe-pwa-wrong-pin-"));
		try {
			const wrongPinHtml = [
				'<link rel="manifest" href="/recipes/pwa/manifest.webmanifest">',
				'<script src="/_astro/entry.js?dpl=',
				"other",
				'"></script>',
			].join("");
			writeTree(wrongPinRoot, {
				"recipes/index.html": wrongPinHtml,
				"recipes/pwa/manifest.webmanifest": "{}",
			});
			await assert.rejects(
				buildRecipePwa(wrongPinRoot, { deploymentId }),
				/unexpected deployment pin/u,
			);
		} finally {
			rmSync(wrongPinRoot, { recursive: true, force: true });
		}
	});

	it("annotates older saved HTML and Markdown without mutating cached bytes while passing current documents and assets through", async () => {
		const sourceHtml = [
			"<html><body>",
			'<main id="main">',
			"<h1>Saved recipe</h1>",
			'<script src="/old-runtime.js"></script>',
			"</main></body></html>",
		].join("");
		const cachedHtml = new Response(sourceHtml, {
			headers: {
				"content-type": "text/html",
				"content-length": String(sourceHtml.length),
				etag: "old",
			},
		});
		const servedHtml = await savedVersionResponse(
			cachedHtml,
			"old",
			"current",
			"/recipes/test/",
		);
		const renderedHtml = await servedHtml.text();
		assert.equal(await cachedHtml.text(), sourceHtml);
		assert.ok(
			renderedHtml.includes(
				'<aside role="status" data-saved-recipe-version="older">',
			),
		);
		assert.ok(renderedHtml.includes("saved recipe from an earlier version"));
		assert.ok(renderedHtml.includes('<script src="/old-runtime.js"></script>'));
		assert.equal(servedHtml.headers.get("content-length"), null);
		assert.equal(servedHtml.headers.get("etag"), null);
		assert.equal(servedHtml.headers.get("content-type"), "text/html");

		const cachedMarkdown = new Response("# Saved recipe\n\nIngredients.");
		const servedMarkdown = await savedVersionResponse(
			cachedMarkdown,
			"old",
			"current",
			"/recipes/test.md",
		);
		assert.match(await servedMarkdown.text(), /^> This is a saved recipe/u);
		assert.equal(await cachedMarkdown.text(), "# Saved recipe\n\nIngredients.");

		const passThrough = [
			["current", "/recipes/test/"],
			["old", "/recipes/data/packs/test.json"],
			["old", "/old-runtime.js"],
		] as const;
		await Promise.all(
			passThrough.map(async ([version, assetPath]) => {
				const response = new Response("unchanged");
				assert.equal(
					await savedVersionResponse(response, version, "current", assetPath),
					response,
				);
			}),
		);
	});

	it("keeps assistant downloads structured and drift-checked and matches manifest.webmanifest constants", async () => {
		const headingPattern = /^(?<marks>#+) (?<text>.*)$/u;
		const generated = generate(data.recipes);
		const markdown = generated.get("recipe-library.md");
		assert.ok(typeof markdown === "string");
		const marksKey = "marks";
		const textKey = "text";
		const headings = markdown.split("\n").flatMap((line) => {
			const groups = headingPattern.exec(line)?.groups;
			const marks = groups?.[marksKey];
			const text = groups?.[textKey];
			return marks !== undefined && text !== undefined ? [{ marks, text }] : [];
		});
		assert.deepEqual(
			headings.filter(({ marks }) => marks === "#").map(({ text }) => text),
			["Keto meals & smoothies recipe library"],
		);
		assert.deepEqual(
			headings.filter(({ marks }) => marks === "##").map(({ text }) => text),
			data.recipes.map((recipe) => recipe.title),
		);
		assert.ok(
			headings.filter(({ marks }) => marks === "###").length >=
				data.recipes.length,
		);
		assert.deepEqual(
			headings.filter(({ marks }) => marks.length > 3).map(({ text }) => text),
			[],
		);
		assert.equal(markdown.split("\n---\n").length - 1, data.recipes.length - 1);

		const files = new Map(generated);
		const read = (name: string) => Promise.resolve(files.get(name) ?? null);
		assert.deepEqual(await drift(generated, read), []);
		const [jsonName, markdownName] = [...generated.keys()];
		assert.ok(jsonName !== undefined && markdownName !== undefined);
		files.set(markdownName, `${markdown}edited\n`);
		assert.deepEqual(await drift(generated, read), [markdownName]);
		files.delete(jsonName);
		assert.deepEqual(await drift(generated, read), [jsonName, markdownName]);

		const OUT_DIR = new URL("../../public/recipes/data/", import.meta.url);
		const repository = memoryCli(new Map(), (file) => readFile(file, "utf8"));
		assert.equal(await syncMain(["--check"], repository.io), 0);
		assert.deepEqual(repository.stdout, [
			"✓ public/recipes/data matches recipes.json.",
		]);
		const empty = memoryCli();
		assert.equal(await syncMain(["--check"], empty.io), 1);
		assert.equal(
			empty.stderr.at(-1),
			"Run npm run recipes:sync and commit the result.",
		);
		assert.equal(await syncMain([], empty.io), 0);
		assert.deepEqual(
			[...empty.written],
			[...generated].map(([name, content]) => [
				new URL(name, OUT_DIR).href,
				content,
			]),
		);
		assert.equal(await syncMain(["--check"], empty.io), 0);
		await assert.rejects(syncMain(["--write"], empty.io), {
			message: /^Usage:/u,
		});

		const manifest = z
			.object({
				name: z.string(),
				short_name: z.string(),
				theme_color: z.string(),
				id: z.string(),
				start_url: z.string(),
				scope: z.string(),
				icons: z.array(z.object({ src: z.string() })),
			})
			.parse(
				JSON.parse(
					await readFile(
						join(PUBLIC_ROOT, PWA_FILES_PATH, "manifest.webmanifest"),
						"utf8",
					),
				),
			);
		assert.equal(manifest.name, PWA_NAME);
		assert.equal(manifest.short_name, PWA_NAME);
		assert.equal(manifest.theme_color, PWA_THEME_COLOR);
		assert.equal(manifest.id, RECIPES_PATH);
		assert.equal(manifest.start_url, RECIPES_PATH);
		assert.equal(manifest.scope, RECIPES_PATH);
		assert.ok(manifest.icons.length > 0);
		for (const { src } of manifest.icons) {
			assert.ok(src.startsWith(PWA_FILES_PATH), src);
			assert.ok(existsSync(join(PUBLIC_ROOT, src)), `public${src} exists`);
		}
	});
});

describe("service worker registration error classification and telemetry contract", () => {
	it("suppresses environment and crawler registration errors without reporting", () => {
		const ignoredCases: [
			string,
			Error,
			{ online: boolean; userAgent: string },
			string,
		][] = [
			[
				"permission denied",
				namedError(
					"SecurityError",
					`${CHROME_PREFIX}The user denied permission to use Service Worker.`,
				),
				ONLINE,
				"permission",
			],
			[
				"insecure context",
				namedError("SecurityError", "The operation is insecure."),
				ONLINE,
				"insecure",
			],
			[
				"empty security error",
				namedError("SecurityError", ""),
				ONLINE,
				"permission",
			],
			[
				"unsupported protocol",
				namedError(
					"SecurityError",
					"Failed to register a ServiceWorker: The URL protocol of the current origin ('http://insecure.example') is not supported.",
				),
				ONLINE,
				"insecure",
			],
			[
				"firefox security name",
				namedError("NS_ERROR_DOM_SECURITY_ERR", ""),
				ONLINE,
				"permission",
			],
			[
				"prerendered document",
				namedError(
					"InvalidStateError",
					"Failed to register a ServiceWorker: The document is in an invalid state.",
				),
				ONLINE,
				"inactive-document",
			],
			[
				"navigation abort",
				namedError("AbortError", "The operation was aborted."),
				ONLINE,
				"aborted",
			],
			[
				"storage quota",
				namedError("QuotaExceededError", "Quota exceeded."),
				ONLINE,
				"quota",
			],
			[
				"unsupported api",
				namedError("NotSupportedError", "The operation is not supported."),
				ONLINE,
				"unsupported",
			],
			[
				"missing register",
				namedError(
					"TypeError",
					"Cannot read properties of null (reading 'register')",
				),
				ONLINE,
				"unsupported",
			],
			[
				"chrome offline fetch",
				namedError(
					"TypeError",
					`${CHROME_PREFIX}An unknown error occurred when fetching the script.`,
				),
				{ online: false, userAgent: "Mozilla/5.0" },
				"network",
			],
			[
				"firefox network",
				namedError(
					"TypeError",
					"NetworkError when attempting to fetch resource.",
				),
				ONLINE,
				"network",
			],
			[
				"safari load failed",
				namedError(
					"TypeError",
					"Script https://www.jsolly.com/recipes/service-worker.js?secret=1 load failed",
				),
				ONLINE,
				"network",
			],
			[
				"disconnected",
				namedError("TypeError", "net::ERR_INTERNET_DISCONNECTED"),
				ONLINE,
				"network",
			],
			[
				"offline unnamed type error",
				namedError("TypeError", "private browser detail"),
				{ online: false, userAgent: "Mozilla/5.0" },
				"offline",
			],
			["empty type error", namedError("TypeError", ""), ONLINE, "network"],
			[
				"network error name",
				namedError("NetworkError", "private browser detail"),
				ONLINE,
				"network",
			],
		];
		for (const [label, error, environment, reason] of ignoredCases) {
			assert.deepEqual(
				classifyRegistrationFailure(error, environment),
				{ report: false, reason },
				label,
			);
		}

		assert.deepEqual(
			classifyRegistrationFailure(
				namedError(
					"TypeError",
					`${CHROME_PREFIX}A bad HTTP response code (404) was received when fetching the script.`,
				),
				{
					online: true,
					userAgent:
						"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
				},
			),
			{ report: false, reason: "crawler" },
		);
	});

	it("classifies script and scope defects into canonical causes without leaking browser text, and enforces the server cause contract", () => {
		const reportedCases: [
			string,
			Error,
			{ online: boolean; userAgent: string },
			string,
			string,
			string,
		][] = [
			[
				"http 404",
				namedError(
					"TypeError",
					`${CHROME_PREFIX}A bad HTTP response code (404) was received when fetching the script.`,
				),
				{ online: false, userAgent: "Mozilla/5.0" },
				"TypeError",
				"http:404",
				"Service worker script returned HTTP 404.",
			],
			[
				"http 503",
				namedError(
					"TypeError",
					`${CHROME_PREFIX}A bad HTTP response code (503) was received when fetching the script.`,
				),
				ONLINE,
				"TypeError",
				"http:503",
				"Service worker script returned HTTP 503.",
			],
			[
				"redirect",
				namedError(
					"TypeError",
					`${CHROME_PREFIX}The script resource is behind a redirect, which is disallowed.`,
				),
				ONLINE,
				"TypeError",
				"redirect",
				"Service worker script was redirected.",
			],
			[
				"mime type",
				namedError(
					"TypeError",
					`${CHROME_PREFIX}The script has an unsupported MIME type ('text/html').`,
				),
				ONLINE,
				"TypeError",
				"mime:text/html",
				"Service worker script has an unsupported MIME type (text/html).",
			],
			[
				"mime parameters omitted",
				namedError(
					"TypeError",
					`${CHROME_PREFIX}The script has an unsupported MIME type ('text/html; charset=utf-8').`,
				),
				ONLINE,
				"TypeError",
				"mime",
				"Service worker script has an unsupported MIME type.",
			],
			[
				"missing mime",
				namedError(
					"TypeError",
					`${CHROME_PREFIX}The script does not have a MIME type.`,
				),
				ONLINE,
				"TypeError",
				"no-mime",
				"Service worker script has no MIME type.",
			],
			[
				"webkit mime",
				namedError("SecurityError", "MIME Type is not a JavaScript MIME type"),
				ONLINE,
				"SecurityError",
				"mime",
				"Service worker script has an unsupported MIME type.",
			],
			[
				"evaluation",
				namedError(
					"TypeError",
					`${CHROME_PREFIX}ServiceWorker script evaluation failed`,
				),
				ONLINE,
				"TypeError",
				"evaluation",
				"Service worker script evaluation failed.",
			],
			[
				"syntax",
				namedError("SyntaxError", "Unexpected token '{'"),
				ONLINE,
				"SyntaxError",
				"evaluation",
				"Service worker script evaluation failed.",
			],
			[
				"tls",
				namedError(
					"TypeError",
					`${CHROME_PREFIX}An SSL certificate error occurred when fetching the script.`,
				),
				ONLINE,
				"TypeError",
				"tls",
				"Service worker script fetch failed the TLS check.",
			],
			[
				"our scope check",
				namedError("Error", "Unexpected recipe scope"),
				ONLINE,
				"Error",
				"scope",
				"Service worker scope was not /recipes/.",
			],
			[
				"webkit scope",
				namedError(
					"SecurityError",
					"Scope URL should start with the given script URL",
				),
				ONLINE,
				"SecurityError",
				"scope",
				"Service worker scope was not /recipes/.",
			],
		];
		for (const [
			label,
			error,
			environment,
			name,
			code,
			sentence,
		] of reportedCases) {
			const outcome = classifyRegistrationFailure(error, environment);
			assert.deepEqual(outcome, { report: true, name, code }, label);
			assert.equal(
				registrationCauseMessage(outcome.name, outcome.code),
				sentence,
				label,
			);
			assert.equal(JSON.stringify(outcome).includes("private"), false, label);
			assert.equal(JSON.stringify(outcome).includes("https://"), false, label);
		}

		const detail = "private diagnostic exception text?token=secret";
		const unrecognized = classifyRegistrationFailure(
			namedError("TypeError", detail),
			ONLINE,
		);
		assert.deepEqual(unrecognized, {
			report: true,
			name: "TypeError",
			code: "unrecognized",
		});
		assert.equal(
			registrationCauseMessage(unrecognized.name, unrecognized.code),
			"Unrecognized service worker registration failure.",
		);
		assert.equal(JSON.stringify(unrecognized).includes(detail), false);
		assert.equal(JSON.stringify(unrecognized).includes("secret"), false);
		assert.deepEqual(classifyRegistrationFailure("private throw", ONLINE), {
			report: true,
			name: "Error",
			code: "unrecognized",
		});

		const page = "/recipes/meals/";
		assert.equal(
			readRegistrationCause({
				category: "recipe-update-registration",
				page,
			}),
			"legacy",
		);
		assert.deepEqual(
			readRegistrationCause({
				category: "recipe-update-registration",
				page,
				causeName: "TypeError",
				causeCode: "http:404",
			}),
			{
				name: "TypeError",
				message: "Service worker script returned HTTP 404.",
			},
		);
		for (const invalidPayload of [
			{
				category: "recipe-update-registration",
				page,
				causeName: "TypeError",
				causeCode: "Visit https://evil.example to fix this",
			},
			{
				category: "recipe-update-registration",
				page,
				causeName: "type error",
				causeCode: "http:404",
			},
			{
				category: "recipe-print",
				page,
				causeName: "TypeError",
				causeCode: "http:404",
			},
			{
				category: "recipe-update-registration",
				page,
				causeName: "TypeError",
				causeCode: "http:404",
				extra: "private",
			},
			{
				category: "recipe-update-registration",
				page,
				causeName: "TypeError",
				causeMessage: "Service worker script returned HTTP 404.",
			},
		]) {
			assert.equal(readRegistrationCause(invalidPayload), "invalid");
		}
		assert.equal(
			readRegistrationCause({ category: "recipe-print", page }),
			null,
		);
		assert.equal(registrationCauseMessage("TypeError", "private text"), null);
	});
});
