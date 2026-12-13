import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "vitest";
import {
	deploymentAssetPin,
	pinStylesheets,
} from "../../build/vercel-static-assets.ts";
import { readBuildEnv } from "../../src/lib/build-env.ts";
import { gitHead, releaseSha } from "../../src/lib/build-release.ts";

describe("Release identity (releaseSha)", () => {
	const VERCEL = "a".repeat(40);
	const GITHUB = "b".repeat(40);
	const CHECKOUT = "c".repeat(40);
	const checkout = () => CHECKOUT;
	const unreachable = () => {
		throw new Error(
			"git must not be read while the environment names a release",
		);
	};
	const invalidBuildSha = /Build requires a full git release SHA/u;

	it("takes the first release source the build environment sets: Vercel, then GitHub Actions, then the checkout", () => {
		assert.equal(
			releaseSha(
				{ VERCEL_GIT_COMMIT_SHA: VERCEL, GITHUB_SHA: GITHUB },
				unreachable,
			),
			VERCEL,
		);
		assert.equal(releaseSha({ GITHUB_SHA: GITHUB }, unreachable), GITHUB);
		assert.equal(releaseSha({}, checkout), CHECKOUT);
	});

	it("releaseSha rejects explicit empty VERCEL_GIT_COMMIT_SHA instead of silently falling through", () => {
		assert.throws(
			() =>
				releaseSha(
					{ VERCEL_GIT_COMMIT_SHA: "", GITHUB_SHA: GITHUB },
					unreachable,
				),
			invalidBuildSha,
		);
	});

	it("rejects an explicit empty GITHUB_SHA instead of falling through to the checkout", () => {
		assert.throws(
			() => releaseSha({ GITHUB_SHA: "" }, checkout),
			invalidBuildSha,
		);
	});

	it.for([
		[
			"a short Vercel SHA",
			{ VERCEL_GIT_COMMIT_SHA: "short", GITHUB_SHA: GITHUB },
		],
		["a short GitHub SHA", { GITHUB_SHA: "short" }],
		[
			"an uppercase SHA",
			{ VERCEL_GIT_COMMIT_SHA: "A".repeat(40), GITHUB_SHA: GITHUB },
		],
		[
			"a 41-character SHA",
			{ VERCEL_GIT_COMMIT_SHA: "a".repeat(41), GITHUB_SHA: GITHUB },
		],
	] as const)("rejects %s", ([, env]) => {
		assert.throws(() => releaseSha(env, unreachable), invalidBuildSha);
	});

	it("rejects a checkout that does not resolve to a full commit", () => {
		assert.throws(() => releaseSha({}, () => "HEAD"), invalidBuildSha);
	});

	it("names the source that held the malformed release", () => {
		assert.throws(
			() => releaseSha({ VERCEL_GIT_COMMIT_SHA: "" }, unreachable),
			/VERCEL_GIT_COMMIT_SHA is ""/u,
		);
		assert.throws(
			() => releaseSha({ GITHUB_SHA: "short" }, unreachable),
			/GITHUB_SHA is "short"/u,
		);
		assert.throws(() => releaseSha({}, () => "HEAD"), /git HEAD is "HEAD"/u);
	});

	it("falls back to the commit this repository has checked out", () => {
		assert.equal(
			releaseSha({}, gitHead),
			execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
		);
	});
});

describe("Build switches: MAINTENANCE_MODE and VERCEL_ENV", () => {
	it("builds the live site outside Vercel when neither switch is set", () => {
		assert.deepEqual(readBuildEnv({}), {
			maintenance: false,
			vercelEnv: undefined,
		});
	});

	it("takes the site offline only for MAINTENANCE_MODE=true", () => {
		assert.equal(readBuildEnv({ MAINTENANCE_MODE: "true" }).maintenance, true);
		assert.equal(
			readBuildEnv({ MAINTENANCE_MODE: "false" }).maintenance,
			false,
		);
	});

	it.for(["production", "preview", "development"] as const)(
		"reads the Vercel %s target",
		(target) => {
			assert.equal(readBuildEnv({ VERCEL_ENV: target }).vercelEnv, target);
		},
	);

	it.for([
		[
			{ MAINTENANCE_MODE: "1" },
			'MAINTENANCE_MODE must be "true" or "false", but is "1".',
		],
		[
			{ MAINTENANCE_MODE: "TRUE" },
			'MAINTENANCE_MODE must be "true" or "false", but is "TRUE".',
		],
		[
			{ MAINTENANCE_MODE: "" },
			'MAINTENANCE_MODE must be "true" or "false", but is "".',
		],
		[
			{ VERCEL_ENV: "Preview" },
			'VERCEL_ENV must be "production", "preview" or "development", but is "Preview".',
		],
		[
			{ VERCEL_ENV: "staging" },
			'VERCEL_ENV must be "production", "preview" or "development", but is "staging".',
		],
		[
			{ VERCEL_ENV: "" },
			'VERCEL_ENV must be "production", "preview" or "development", but is "".',
		],
	] as const)("fails the build on %o", ([env, message]) => {
		assert.throws(() => readBuildEnv(env), { name: "Error", message });
	});
});

describe("Vercel static asset pinning", () => {
	const DEPLOYMENT = "dpl_fixture_A";

	it("pins assets only on Vercel, which must enable Skew Protection and name the deployment", () => {
		assert.equal(deploymentAssetPin({}), undefined);
		assert.equal(
			deploymentAssetPin({
				VERCEL: "1",
				VERCEL_SKEW_PROTECTION_ENABLED: "1",
				VERCEL_DEPLOYMENT_ID: DEPLOYMENT,
			}),
			DEPLOYMENT,
		);
		assert.throws(
			() => deploymentAssetPin({ VERCEL: "1" }),
			/Skew Protection/u,
		);
		assert.throws(
			() =>
				deploymentAssetPin({
					VERCEL: "1",
					VERCEL_SKEW_PROTECTION_ENABLED: "1",
				}),
			/VERCEL_DEPLOYMENT_ID/u,
		);
		assert.throws(
			() =>
				deploymentAssetPin({
					VERCEL: "1",
					VERCEL_SKEW_PROTECTION_ENABLED: "1",
					VERCEL_DEPLOYMENT_ID: "",
				}),
			/VERCEL_DEPLOYMENT_ID/u,
		);
		assert.throws(
			() =>
				deploymentAssetPin({
					VERCEL: "true",
					VERCEL_SKEW_PROTECTION_ENABLED: "1",
					VERCEL_DEPLOYMENT_ID: DEPLOYMENT,
				}),
			/VERCEL must be "1"/u,
		);
	});

	it("pins same-origin stylesheet links and keeps every other byte, scripts and hydration comments included", () => {
		const script =
			'<script>const text = "<link rel=stylesheet href=/_astro/not-real.css>";</script>';
		const page = (main: string, theme: string, fallback: string) =>
			`<!doctype html><html><head>${script}<link rel="stylesheet" ${main}><link rel="stylesheet" ${theme}></head><body><!--[--><noscript><link rel="STYLESHEET" ${fallback}></noscript><!--]--><link rel="stylesheet" href="https://other.invalid/remote.css"><a href="/_astro/main.css">Download</a></body></html>`;
		const html = page(
			'href="/_astro/main.css"',
			'href="/_astro/theme.css?v=1"',
			"href='/_astro/fallback.css'",
		);
		const pinned = page(
			'href="/_astro/main.css?dpl=dpl_fixture_A"',
			'href="/_astro/theme.css?v=1&amp;dpl=dpl_fixture_A"',
			'href="/_astro/fallback.css?dpl=dpl_fixture_A"',
		);

		assert.equal(pinStylesheets(html, DEPLOYMENT), pinned);
		assert.equal(pinStylesheets(pinned, DEPLOYMENT), pinned);
	});

	it("leaves a page without same-origin stylesheet links byte-for-byte unchanged", () => {
		const html =
			'<!doctype html><html><head><link rel="preload" href="/_astro/main.css" as="style"><link rel="stylesheet" href="/_astro/main.js"><link rel="stylesheet" href="/styles/site.css"></head><body></body></html>';
		assert.equal(pinStylesheets(html, DEPLOYMENT), html);
	});
});
