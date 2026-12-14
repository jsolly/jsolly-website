import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
	auditSite,
	type Logger,
	type PageAudit,
} from "../../monitoring/check-accessibility.ts";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";

/** One call a recording log received: its level and message, then any details. */
type LoggedLine = readonly [
	level: "info" | "error",
	message: string,
	...details: unknown[],
];

interface RecordingLog {
	readonly log: Logger;
	/** Every call, in order. */
	readonly lines: LoggedLine[];
}

/** A Logger that keeps every call it receives, in order. */
function recordingLog(): RecordingLog {
	const lines: LoggedLine[] = [];
	return {
		lines,
		log: {
			info: (line) => {
				lines.push(["info", line]);
			},
			error: (message, ...details) => {
				lines.push(["error", message, ...details]);
			},
		},
	};
}

// Two documents whose axe outcome is known from the WCAG rules themselves: a
// complete landmark page, and the same page with an <img> that has no text
// alternative (axe's image-alt rule, WCAG 1.1.1).
const page = (title: string, body: string) =>
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
const DOCUMENTS: ReadonlyMap<string, string> = new Map([
	["/clean/", page("Clean", "<p>Every image here has a text alternative.</p>")],
	["/missing-alt/", page("Missing alt", '<img src="/pixel.png">')],
]);

let server: Server;
let origin: string;
let browser: Browser;

beforeAll(async () => {
	server = createServer((request, response) => {
		const html = DOCUMENTS.get(request.url ?? "");
		if (html === undefined) {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		response.end(html);
	});
	await new Promise<void>((listening) => {
		server.listen(0, "127.0.0.1", listening);
	});
	const address = server.address();
	if (address === null || typeof address === "string")
		throw new Error("The audit fixture did not bind a TCP port");
	origin = `http://127.0.0.1:${address.port}`;
	browser = await launchLoopbackBrowser();
});

afterAll(async () => {
	await browser.close();
	await new Promise<void>((closed, failed) => {
		server.close((error) => (error ? failed(error) : closed()));
	});
});

/** Each page-viewport as `<width> <path>: <violated rule ids>`, in a stable order. */
const findings = (results: readonly PageAudit[]) =>
	results
		.map(
			({ width, path, violations }) =>
				`${width} ${path}: ${violations.map(({ id }) => id).join(",")}`,
		)
		.sort((a, b) => a.localeCompare(b));

describe("auditSite", () => {
	it("audits every page at every width in its own context and reports axe's violations", async () => {
		const { log, lines } = recordingLog();
		const audit = await auditSite({
			origin,
			pages: ["/clean/", "/missing-alt/"],
			widths: [1280, 390],
			browser,
			log,
		});
		assert.deepEqual(audit.failures, []);
		assert.deepEqual(findings(audit.results), [
			"1280 /clean/: ",
			"1280 /missing-alt/: image-alt",
			"390 /clean/: ",
			"390 /missing-alt/: image-alt",
		]);
		assert.deepEqual(
			lines.toSorted(([, a], [, b]) => a.localeCompare(b)),
			[
				["info", "1280 /clean/: 0 violations, 0 need review"],
				["info", "1280 /missing-alt/: 1 violations, 0 need review"],
				["info", "390 /clean/: 0 violations, 0 need review"],
				["info", "390 /missing-alt/: 1 violations, 0 need review"],
			],
		);
	});

	it("records a page that fails to load and still audits the rest of the queue", async () => {
		const { log } = recordingLog();
		const audit = await auditSite({
			origin,
			pages: ["/gone/", "/clean/", "/missing-alt/"],
			widths: [390],
			browser,
			log,
		});
		assert.equal(audit.failures.length, 1);
		const [failure] = audit.failures;
		assert.ok(failure instanceof Error);
		assert.equal(failure.message, "Failed to load /gone/: 404");
		assert.deepEqual(findings(audit.results), [
			"390 /clean/: ",
			"390 /missing-alt/: image-alt",
		]);
	});
});
