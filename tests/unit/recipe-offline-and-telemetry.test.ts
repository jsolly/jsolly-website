import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { z } from "zod";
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
import { messagesAt } from "../support/fake-ports.ts";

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

describe("saved-version notices and assistant downloads", () => {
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
		assert.equal(await syncMain(["--check"], repository.deps), 0);
		assert.deepEqual(repository.lines, [
			["info", "✓ public/recipes/data matches recipes.json."],
		]);
		const empty = memoryCli();
		assert.equal(await syncMain(["--check"], empty.deps), 1);
		assert.equal(
			messagesAt(empty.lines, "error").at(-1),
			"Run npm run recipes:sync and commit the result.",
		);
		assert.equal(await syncMain([], empty.deps), 0);
		assert.deepEqual(
			[...empty.written],
			[...generated].map(([name, content]) => [
				new URL(name, OUT_DIR).href,
				content,
			]),
		);
		assert.equal(await syncMain(["--check"], empty.deps), 0);
		await assert.rejects(syncMain(["--write"], empty.deps), {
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
