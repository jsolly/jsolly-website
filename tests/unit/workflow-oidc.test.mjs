import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { parse } from "yaml";

const MAIN_REF_GUARD = /github\.ref == 'refs\/heads\/main'/u;

// A token minted in any main-context run carries the subject shared-infra's
// scheduled-checks role trusts, so only the two scheduled-check report jobs may
// hold id-token: write, and neither may install npm dependencies alongside it.
it("only the main scheduled-check report jobs can mint an OIDC token", () => {
	const dir = ".github/workflows";
	const mints = (permissions) =>
		permissions === "write-all" || permissions?.["id-token"] === "write";
	const holders = readdirSync(dir)
		.filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
		.sort()
		.flatMap((name) => {
			const workflow = parse(readFileSync(join(dir, name), "utf8"));
			return [
				...(mints(workflow.permissions) ? [`${name}:*`] : []),
				...Object.entries(workflow.jobs)
					.filter(([, job]) => mints(job.permissions))
					.map(([id]) => `${name}:${id}`),
			];
		});
	assert.deepEqual(holders, ["a11y.yml:report", "production-smoke.yml:report"]);

	for (const name of ["a11y.yml", "production-smoke.yml"]) {
		const workflow = parse(readFileSync(join(dir, name), "utf8"));
		assert.deepEqual(workflow.permissions, { contents: "read" });
		assert.deepEqual(workflow.jobs.report.permissions, {
			contents: "read",
			"id-token": "write",
		});
		assert.match(workflow.jobs.report.if, MAIN_REF_GUARD);
		assert.ok(
			!workflow.jobs.report.steps.some((step) => step.run?.includes("npm")),
		);
	}
});
