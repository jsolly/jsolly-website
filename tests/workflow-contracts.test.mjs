import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { parse } from "yaml";

// A token minted in any main-context run carries the subject shared-infra's
// scheduled-checks role trusts, so only the two scheduled-check report jobs may
// hold id-token: write: Accessibility from push, schedule and dispatch runs on
// main, and Production smoke from schedule and dispatch runs on main.
it("only the scheduled-check report jobs can mint an OIDC token", () => {
	const dir = ".github/workflows";
	const mints = (permissions) =>
		permissions === "write-all" || permissions?.["id-token"] === "write";
	const holders = readdirSync(dir)
		.filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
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
	const a11y = parse(readFileSync(join(dir, "a11y.yml"), "utf8"));
	assert.deepEqual(
		Object.keys(a11y.on).sort((firstValue, secondValue) =>
			firstValue < secondValue ? -1 : firstValue > secondValue ? 1 : 0,
		),
		["push", "schedule", "workflow_dispatch"],
	);
	assert.deepEqual(a11y.on.push, { branches: ["main"] });
	assert.deepEqual(a11y.permissions, { contents: "read" });
	assert.deepEqual(a11y.jobs.report.permissions, {
		contents: "read",
		"id-token": "write",
	});
	assert.equal(a11y.jobs.audit.if, "github.ref == 'refs/heads/main'");
	// Reporting runs after failures, never after cancellation, and installs no
	// dependencies alongside the token.
	assert.equal(
		a11y.jobs.report.if,
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
		"${{ !cancelled() && github.ref == 'refs/heads/main' }}",
	);
	assert.ok(!a11y.jobs.report.steps.some((step) => step.run?.includes("npm")));

	const smoke = parse(readFileSync(join(dir, "production-smoke.yml"), "utf8"));
	assert.deepEqual(smoke.permissions, { contents: "read" });
	assert.deepEqual(smoke.jobs.report.permissions, {
		contents: "read",
		"id-token": "write",
	});
	assert.equal(smoke.jobs.report.needs, "smoke");
	// Never on deployment_status, whose token subject follows the deployment's ref.
	assert.equal(
		smoke.jobs.report.if,
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
		"${{ !cancelled() && github.ref == 'refs/heads/main' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') }}",
	);
	assert.ok(!smoke.jobs.report.steps.some((step) => step.run?.includes("npm")));
	// The smoke job alone decides the run's conclusion that release checks follow.
	assert.equal(smoke.jobs.report["continue-on-error"], true);
	assert.deepEqual(smoke.jobs.smoke.outputs, {
		"release-sha":
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
			"${{ steps.scheduled-release.outputs.sha || github.event.deployment.sha || inputs.release_sha }}",
	});
	// The token-holding job restores no cache another job could have written.
	assert.deepEqual(toolCaching(smoke.jobs.report), UNCACHED_NODE);
	// Every run step but the pinned-tool check and token clearing after mise-action.
	const reporter = smoke.jobs.report.steps.filter(
		(step) =>
			step.run &&
			![
				"Pinned tools resolve to their install directories",
				"Clear mise's GitHub token",
			].includes(step.name),
	);
	assert.deepEqual(
		reporter.map(({ run, env }) => ({ run, env })),
		[
			{
				run: "node monitoring/production-smoke-report.mjs",
				env: {
					// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
					SMOKE_JOB_RESULT: "${{ needs.smoke.result }}",
					// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
					SMOKE_RELEASE_SHA: "${{ needs.smoke.outputs.release-sha }}",
				},
			},
		],
	);
});

const workflow = (name) =>
	parse(readFileSync(join(".github/workflows", name), "utf8"));
const workflowNames = () =>
	readdirSync(".github/workflows").filter((name) => name.endsWith(".yml"));

const byName = (firstValue, secondValue) =>
	firstValue < secondValue ? -1 : firstValue > secondValue ? 1 : 0;
const UNPINNED_INSTALLERS = ["actions/setup-node@", "astral-sh/setup-uv@"];

// What a job's tool installs and caches: its mise-action inputs, and whether it
// restores any other Actions cache.
const toolCaching = (job) => ({
	installs: job.steps
		.filter((step) => step.uses?.startsWith("jdx/mise-action@"))
		.map((step) => step.with),
	cached: job.steps.some((step) => step.uses?.startsWith("actions/cache@")),
});
// A job that can mint an OIDC token installs the pinned Node with mise-action's
// cache off and restores no other cache.
const UNCACHED_NODE = {
	installs: [
		{
			version: "2026.9.12",
			add_shims_to_path: false,
			install_args: "node",
			cache: false,
		},
	],
	cached: false,
};

it("PR CI audits the sample and the Accessibility workflow audits every page", () => {
	const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
	assert.equal(scripts["check:a11y"], "node monitoring/check-accessibility.ts");
	assert.equal(
		scripts["check:a11y:sample"],
		"node monitoring/check-accessibility.ts --sample",
	);
	const runs = (steps) =>
		steps.filter((step) => step.run?.includes("check:a11y"));
	const { audit, report } = workflow("a11y.yml").jobs;
	assert.deepEqual(
		runs(audit.steps).map((step) => step.run),
		["npm run check:a11y"],
	);
	assert.deepEqual(
		runs(workflow("ci.yml").jobs.built.steps).map(({ if: when, run }) => ({
			if: when,
			run,
		})),
		[
			{
				if: "steps.preparation.outputs.run_full == 'true' && matrix.shard == 1",
				run: "npm run check:a11y:sample",
			},
		],
	);
	// The report finds the audit's artifact by ID, also when only it is re-run.
	const upload = audit.steps.find((step) => step.id === "results");
	assert.ok(upload.uses.startsWith("actions/upload-artifact@"));
	assert.deepEqual(audit.outputs, {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
		"artifact-id": "${{ steps.results.outputs.artifact-id }}",
	});
	const download = report.steps.find((step) =>
		step.uses?.startsWith("actions/download-artifact@"),
	);
	assert.equal(download.if, "needs.audit.outputs.artifact-id != ''");
	assert.deepEqual(download.with, {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
		"artifact-ids": "${{ needs.audit.outputs.artifact-id }}",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
		path: "${{ runner.temp }}/a11y",
	});
	// The reporter tells a setup failure (no ID) from a failed handoff (an ID).
	assert.deepEqual(
		report.steps.find(
			(step) => step.run === "node monitoring/accessibility-report.mjs",
		).env,
		{
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
			AUDIT_JOB_RESULT: "${{ needs.audit.result }}",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
			A11Y_ARTIFACT_ID: "${{ needs.audit.outputs.artifact-id }}",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
			A11Y_RESULTS: "${{ runner.temp }}/a11y/accessibility-results.json",
			A11Y_SYNTHETIC:
				// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
				"${{ github.event_name == 'workflow_dispatch' && inputs.synthetic_violation && 'true' || 'false' }}",
		},
	);
	// The OIDC job restores no cache, mise-action's included.
	assert.deepEqual(toolCaching(report), UNCACHED_NODE);
});

// mise.lock and .mise.toml own every tool pin. Each mise-action step installs
// without shims or its tool cache and is followed, under its own condition, by
// the step that clears any GitHub token mise-action left and by the check that
// its tools resolve to their locked install directories.
it("every workflow installs pinned tools through mise-action without shims or cache, checked and token-cleared", () => {
	const installs = [];
	for (const name of workflowNames()) {
		for (const [id, job] of Object.entries(workflow(name).jobs)) {
			const steps = job.steps ?? [];
			for (const [index, step] of steps.entries()) {
				assert.ok(
					!UNPINNED_INSTALLERS.some((prefix) => step.uses?.startsWith(prefix)),
					`${name}:${id} installs a tool outside mise.lock: ${step.uses}`,
				);
				if (!step.uses?.startsWith("jdx/mise-action@")) continue;
				installs.push(`${name}:${id}`);
				assert.equal(step.with.add_shims_to_path, false, `${name}:${id}`);
				assert.equal(step.with.version, "2026.9.12", `${name}:${id}`);
				// A restored tool cache is unverified: another run, an earlier PR commit's included,
				// could have written it, and nothing checks an install mise finds already there.
				assert.equal(step.with.cache, false, `${name}:${id}`);
				// The token clear comes first, before any later step runs repository scripts.
				const [clear, check] = steps.slice(index + 1, index + 3);
				assert.deepEqual(
					{ if: check.if, run: check.run },
					{
						if: step.if,
						run: `bash gate/check-mise-installs.sh ${step.with.install_args}`,
					},
					`${name}:${id}`,
				);
				assert.deepEqual(
					{ name: clear.name, if: clear.if, run: clear.run },
					{
						name: "Clear mise's GitHub token",
						if: step.if,
						run: 'echo "MISE_GITHUB_TOKEN=" >> "$GITHUB_ENV"',
					},
					`${name}:${id}`,
				);
			}
		}
	}
	assert.deepEqual(installs.sort(byName), [
		"a11y.yml:audit",
		"a11y.yml:report",
		"ci.yml:built",
		"ci.yml:ci",
		"ci.yml:prepare",
		"legacy-redirects.yml:verify",
		"production-smoke.yml:report",
		"production-smoke.yml:smoke",
		"security.yml:security",
	]);
});

// Repository setup never runs in CI, so a CI step that runs the security scanners from the
// pinned-tools record names this job's own fix for a refusal, as gate/ci-prepare.sh does.
it("every CI security scan names its job's pinned-tools fix, never repository setup", () => {
	const scans = workflowNames().flatMap((name) =>
		Object.entries(workflow(name).jobs).flatMap(([id, job]) =>
			(job.steps ?? [])
				.filter((step) => step.run?.includes("gate/security-scan.py"))
				.map((step) => ({ job: `${name}:${id}`, steps: job.steps, step })),
		),
	);
	assert.deepEqual(
		scans.map(({ job }) => job),
		["security.yml:security"],
	);
	for (const { job, steps, step } of scans) {
		const install = steps.find((other) =>
			other.uses?.startsWith("jdx/mise-action@"),
		);
		assert.ok(install, job);
		assert.equal(step.run, "python3 gate/security-scan.py ci", job);
		assert.equal(
			step.env?.GATE_PINNED_FIX,
			`Fix: run bash gate/check-mise-installs.sh ${install.with.install_args} right after this job's mise-action step installs them, which records them, then rerun the job`,
			job,
		);
	}
});

// A job that restores ~/.npm without running npm ci saves an empty cache under
// the shared key, and every later job restores it as a hit.
it("every npm cache keys on mise.lock and package-lock.json and follows npm ci", () => {
	const cached = workflowNames().flatMap((name) =>
		Object.entries(workflow(name).jobs).flatMap(([id, job]) =>
			(job.steps ?? [])
				.filter(
					(step) =>
						step.uses?.startsWith("actions/cache@") &&
						step.with?.path === "~/.npm",
				)
				.map((step) => ({
					job: `${name}:${id}`,
					step,
					npmCi: job.steps.find((other) => other.run === "npm ci"),
				})),
		),
	);
	assert.deepEqual(cached.map(({ job }) => job).sort(byName), [
		"a11y.yml:audit",
		"ci.yml:built",
		"ci.yml:prepare",
		"legacy-redirects.yml:verify",
		"production-smoke.yml:smoke",
	]);
	for (const { job, step, npmCi } of cached) {
		assert.equal(
			step.with.key,
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
			"npm-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('mise.lock', 'package-lock.json') }}",
			job,
		);
		assert.ok(npmCi, job);
		// Preparation's npm ci is conditional, so its cache must be too.
		assert.equal(step.if, npmCi.if, job);
	}
	assert.equal(
		cached.find(({ job }) => job === "ci.yml:prepare").step.if,
		"steps.verified-tree.outputs.run_full != 'false'",
	);
});
