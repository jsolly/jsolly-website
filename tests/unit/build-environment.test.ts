import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { pinStylesheets } from "../../build/vercel-static-assets.ts";
import { readBuildEnv } from "../../src/lib/build-env.ts";
import { gitHead, releaseSha } from "../../src/lib/build-release.ts";

describe("Release identity", () => {
	const VERCEL = "a".repeat(40);
	const GITHUB = "b".repeat(40);
	const CHECKOUT = "c".repeat(40);
	const checkout = () => CHECKOUT;
	const unreachable = () => {
		throw new Error(
			"git must not be read while the environment names a release",
		);
	};
	// Malformed, so each failure names the source the build actually read.
	const unresolvedCheckout = () => "HEAD";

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

	it.for([
		[
			{ VERCEL_GIT_COMMIT_SHA: "", GITHUB_SHA: GITHUB },
			'Build requires a full git release SHA, but VERCEL_GIT_COMMIT_SHA is "".',
		],
		[
			{ GITHUB_SHA: "" },
			'Build requires a full git release SHA, but GITHUB_SHA is "".',
		],
		[
			{ VERCEL_GIT_COMMIT_SHA: "short", GITHUB_SHA: GITHUB },
			'Build requires a full git release SHA, but VERCEL_GIT_COMMIT_SHA is "short".',
		],
		[
			{ GITHUB_SHA: "short" },
			'Build requires a full git release SHA, but GITHUB_SHA is "short".',
		],
		[
			{ VERCEL_GIT_COMMIT_SHA: "A".repeat(40), GITHUB_SHA: GITHUB },
			`Build requires a full git release SHA, but VERCEL_GIT_COMMIT_SHA is "${"A".repeat(40)}".`,
		],
		[
			{ VERCEL_GIT_COMMIT_SHA: "a".repeat(41), GITHUB_SHA: GITHUB },
			`Build requires a full git release SHA, but VERCEL_GIT_COMMIT_SHA is "${"a".repeat(41)}".`,
		],
		[{}, 'Build requires a full git release SHA, but git HEAD is "HEAD".'],
	] as const)("fails the build on %o", ([env, message]) => {
		assert.throws(() => releaseSha(env, unresolvedCheckout), {
			name: "Error",
			message,
		});
	});
});

describe("Release from the checkout", () => {
	const NAME = "Fixture";
	const EMAIL = "fixture@example.com";
	const DATE = "1767225600 +0000";
	const MESSAGE = "Fixture release";

	// A Git object's ID is the SHA-1 of "<type> <byte length>\0<body>"
	// (https://git-scm.com/book/en/v2/Git-Internals-Git-Objects).
	const objectId = (type: string, body: string) =>
		createHash("sha1")
			.update(`${type} ${Buffer.byteLength(body)}\0${body}`)
			.digest("hex");
	const signature = `${NAME} <${EMAIL}> ${DATE}`;
	const FIXTURE_COMMIT = objectId(
		"commit",
		`tree ${objectId("tree", "")}\nauthor ${signature}\ncommitter ${signature}\n\n${MESSAGE}\n`,
	);

	const FIXTURE_GIT_ENV = {
		// Without what Git exports to its hooks (GIT_DIR, GIT_INDEX_FILE), the
		// fixture commands act on the fixture even when a commit hook runs them.
		...Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
		),
		GIT_CONFIG_GLOBAL: devNull,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: NAME,
		GIT_AUTHOR_EMAIL: EMAIL,
		GIT_AUTHOR_DATE: DATE,
		GIT_COMMITTER_NAME: NAME,
		GIT_COMMITTER_EMAIL: EMAIL,
		GIT_COMMITTER_DATE: DATE,
	};
	const fixtureGit = (cwd: string, ...args: readonly string[]) =>
		execFileSync("git", args, { cwd, env: FIXTURE_GIT_ENV, stdio: "ignore" });

	let root = "";
	let repository = "";
	let notRepository = "";

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "git-head-"));
		repository = join(root, "repository");
		notRepository = join(root, "not-a-repository");
		mkdirSync(repository);
		mkdirSync(notRepository);
		fixtureGit(repository, "init", "-q", "--object-format=sha1");
		fixtureGit(repository, "commit", "-q", "--allow-empty", "-m", MESSAGE);
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("releases the commit the checkout has at HEAD when the environment names none", () => {
		assert.equal(releaseSha({}, gitHead(repository)), FIXTURE_COMMIT);
	});

	it("fails the build when the checkout is not a git repository", () => {
		assert.throws(
			() => releaseSha({}, gitHead(notRepository)),
			/not a git repository/u,
		);
	});
});

describe("Build switches", () => {
	const DEPLOYMENT = "dpl_fixture_A";
	const PINNING =
		"Vercel asset pinning requires enabled Skew Protection and VERCEL_DEPLOYMENT_ID.";

	it("builds the live, unpinned site outside Vercel when no switch is set", () => {
		assert.deepEqual(readBuildEnv({}), {
			maintenance: false,
			vercelEnv: undefined,
			assetPin: undefined,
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

	it("pins a Vercel build's assets to its deployment under Skew Protection", () => {
		assert.equal(
			readBuildEnv({
				VERCEL: "1",
				VERCEL_SKEW_PROTECTION_ENABLED: "1",
				VERCEL_DEPLOYMENT_ID: DEPLOYMENT,
			}).assetPin,
			DEPLOYMENT,
		);
	});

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
		[
			{
				VERCEL: "true",
				VERCEL_SKEW_PROTECTION_ENABLED: "1",
				VERCEL_DEPLOYMENT_ID: DEPLOYMENT,
			},
			'VERCEL must be "1" on Vercel builds, but is "true".',
		],
		[{ VERCEL: "1", VERCEL_DEPLOYMENT_ID: DEPLOYMENT }, PINNING],
		[
			{
				VERCEL: "1",
				VERCEL_SKEW_PROTECTION_ENABLED: "0",
				VERCEL_DEPLOYMENT_ID: DEPLOYMENT,
			},
			PINNING,
		],
		[{ VERCEL: "1", VERCEL_SKEW_PROTECTION_ENABLED: "1" }, PINNING],
		[
			{
				VERCEL: "1",
				VERCEL_SKEW_PROTECTION_ENABLED: "1",
				VERCEL_DEPLOYMENT_ID: "",
			},
			PINNING,
		],
	] as const)("fails the build on %o", ([env, message]) => {
		assert.throws(() => readBuildEnv(env), { name: "Error", message });
	});
});

describe("Stylesheet pinning", () => {
	const DEPLOYMENT = "dpl_fixture_A";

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
