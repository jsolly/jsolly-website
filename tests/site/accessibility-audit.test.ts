import assert from "node:assert/strict";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, it } from "vitest";
import { auditSite } from "../../monitoring/check-accessibility.ts";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { findings } from "./audit-findings.ts";
import { recordingLog } from "./recording-log.ts";
import {
	type ServedDocuments,
	serveAuditDocuments,
} from "./serve-audit-documents.ts";

let site: ServedDocuments;
let browser: Browser;

beforeAll(async () => {
	site = await serveAuditDocuments();
	browser = await launchLoopbackBrowser();
});

afterAll(async () => {
	await browser.close();
	await site.close();
});

describe("auditSite", () => {
	it("audits every page at every width in its own context and reports axe's violations", async () => {
		const { log, lines } = recordingLog();
		const audit = await auditSite({
			origin: site.origin,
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
			origin: site.origin,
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
