import assert from "node:assert/strict";
import { describe } from "vitest";
import { auditSite } from "../../monitoring/check-accessibility.ts";
import { it as suiteIt } from "../suite.helpers.ts";
import {
	findings,
	recordingLog,
	serveAuditDocuments,
} from "./audit-fixture.helpers.ts";

const it = suiteIt.extend(
	"documents",
	{ scope: "file" },
	// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; the documents have none.
	async ({}, { onCleanup }) => {
		const documents = await serveAuditDocuments();
		onCleanup(() => documents.close());
		return documents;
	},
);

describe("auditSite", () => {
	it("audits every page at every width in its own context and reports axe's violations", async ({
		documents,
		browser,
	}) => {
		const { log, lines } = recordingLog();
		const audit = await auditSite({
			origin: documents.origin,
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
});
