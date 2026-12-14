// The deployments the recipe app's offline browser suite switches between,
// served from one origin with a browser that can reach nothing else.
//
// A and B are copies of the built recipe app as if built at releases
// "aaaa…" and "bbbb…", each with its own worker. Two marker files that the
// landing page links, so the shell installs them, carry each copy's release,
// letting a page tell which deployment served a subresource. "broken" serves
// B without one icon the shell installs, so its download fails; "maintenance"
// serves A without its worker, as a maintenance build deploys.
import {
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { globby } from "globby";
import type { Browser } from "playwright";
import { nodeSnapshotPorts } from "../../build/recipes/pwa-build.ts";
import {
	buildRecipePwa,
	type RecipePwa,
} from "../../build/recipes/pwa-snapshot.ts";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { fieldsOf } from "../../src/lib/guards.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";
import type { VercelSite } from "../support/vercel-site.ts";
import { serveStatic } from "./pages.mjs";

type Deployment = "A" | "B" | "broken" | "maintenance";

/** A copy of the built recipe app at its own release, with the worker the build wrote for it. */
interface BuiltRelease extends RecipePwa {
	readonly release: ReleaseId;
	readonly directory: string;
}

export interface RecipePwaFixture {
	readonly browser: Browser;
	readonly origin: string;
	/** Every request the origin answered so far, in arrival order. */
	readonly requests: VercelSite["requests"];
	readonly releases: { readonly A: BuiltRelease; readonly B: BuiltRelease };
	/** Switches what the origin serves to `deployment`, atomically. */
	deploy(deployment: Deployment): Promise<void>;
	close(): Promise<void>;
}

/** The marker files each release's landing page links, by site path. */
export const MARKERS = {
	json: "/recipes/data/pwa-test-marker.json",
	markdown: "/recipes/data/pwa-test-marker.md",
} as const;

const RECIPES = "recipes";
/** What a copy rewrites: the recipe pages, their Markdown and their data. */
const RELEASED_TEXT = /\.(?:html|md|json)$/u;

async function builtRelease(dist: string): Promise<ReleaseId> {
	const value: unknown = JSON.parse(
		await readFile(join(dist, "release.json"), "utf8"),
	);
	const { sha } = fieldsOf(value);
	if (!isReleaseId(sha))
		throw new Error(
			`${dist}/release.json names no release: ${JSON.stringify(sha)}`,
		);
	return sha;
}

/** The release whose SHA repeats one hex digit. */
function repeatedRelease(digit: string): ReleaseId {
	const release = digit.repeat(40);
	if (!isReleaseId(release)) throw new Error(`${digit} is not a hex digit`);
	return release;
}

/**
 * Copies the recipe app in `dist` to `directory` as if built at `release`:
 * every recipe file that names the built release, in its name or its text,
 * names `release` instead. Everything outside /recipes/, and the
 * illustrations, stays a link into `dist`, which nothing here writes through.
 */
async function copyAtRelease(
	dist: string,
	directory: string,
	release: ReleaseId,
): Promise<BuiltRelease> {
	const built = await builtRelease(dist);
	await mkdir(join(directory, RECIPES), { recursive: true });
	await Promise.all([
		...(await readdir(dist))
			.filter((entry) => entry !== RECIPES && entry !== "release.json")
			.map((entry) => symlink(join(dist, entry), join(directory, entry))),
		symlink(join(dist, RECIPES, "media"), join(directory, RECIPES, "media")),
		writeFile(
			join(directory, "release.json"),
			JSON.stringify({ sha: release }),
		),
	]);
	const files = await globby("**/*", {
		cwd: join(dist, RECIPES),
		ignore: ["media/**"],
	});
	await Promise.all(
		files.map(async (file) => {
			const source = join(dist, RECIPES, file);
			const target = join(directory, RECIPES, file.replaceAll(built, release));
			await mkdir(dirname(target), { recursive: true });
			if (!RELEASED_TEXT.test(file)) return copyFile(source, target);
			const text = await readFile(source, "utf8");
			return writeFile(target, text.replaceAll(built, release));
		}),
	);

	const landing = join(directory, RECIPES, "index.html");
	const html = await readFile(landing, "utf8");
	if (!html.includes(`data-release="${release}"`) || !html.includes("</head>"))
		throw new Error(
			`${dist}/recipes/index.html has no head naming the built release ${built}`,
		);
	const links = Object.values(MARKERS)
		.map((path) => `<link rel="alternate" type="text/markdown" href="${path}">`)
		.join("");
	await Promise.all([
		writeFile(landing, html.replace("</head>", `${links}</head>`)),
		writeFile(join(directory, MARKERS.json), JSON.stringify({ release })),
		writeFile(join(directory, MARKERS.markdown), `# Release ${release}\n`),
	]);
	const pwa = await buildRecipePwa(nodeSnapshotPorts(directory), {
		assetPin: undefined,
	});
	return { ...pwa, release, directory };
}

/**
 * `source` at `target` without the file at relative path `omitted`: links to
 * each entry beside it, so the variant copies no bytes.
 */
async function linkedWithout(
	source: string,
	target: string,
	omitted: string,
): Promise<void> {
	const [entry, ...rest] = omitted.split("/");
	await mkdir(target, { recursive: true });
	await Promise.all(
		(await readdir(source)).map((name) => {
			if (name !== entry)
				return symlink(join(source, name), join(target, name));
			return rest.length === 0
				? Promise.resolve()
				: linkedWithout(join(source, name), join(target, name), rest.join("/"));
		}),
	);
}

/**
 * Builds every deployment from the site in `dist`, serves A, and launches the
 * browser. A setup that fails part-way removes what it made.
 */
export async function openRecipePwaFixture(
	dist = resolve("dist"),
): Promise<RecipePwaFixture> {
	const root = await mkdtemp(join(tmpdir(), "recipe-pwa-test-"));
	const closers: (() => Promise<void>)[] = [
		() => rm(root, { recursive: true, force: true }),
	];
	const close = async () => {
		const failures: unknown[] = [];
		for (const closer of closers.splice(0).reverse()) {
			try {
				// biome-ignore lint/performance/noAwaitInLoops: each resource closes before the one it depends on.
				await closer();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length > 0)
			throw new AggregateError(failures, "Recipe PWA fixture did not close");
	};
	try {
		const [A, B] = await Promise.all([
			copyAtRelease(dist, join(root, "A"), repeatedRelease("a")),
			copyAtRelease(dist, join(root, "B"), repeatedRelease("b")),
		]);
		const directories: Readonly<Record<Deployment, string>> = {
			A: A.directory,
			B: B.directory,
			broken: join(root, "broken"),
			maintenance: join(root, "maintenance"),
		};
		await Promise.all([
			linkedWithout(
				B.directory,
				directories.broken,
				"recipes/pwa/icon-512.png",
			),
			linkedWithout(
				A.directory,
				directories.maintenance,
				"recipes/service-worker.js",
			),
		]);
		const served = join(root, "served");
		const deploy = async (deployment: Deployment) => {
			const next = `${served}.next`;
			await symlink(directories[deployment], next, "dir");
			await rename(next, served);
		};
		await deploy("A");
		const site = await serveStatic(served, {
			Vary: "Accept",
			"Cache-Control": "no-store",
		});
		closers.push(site.close);
		const browser = await launchLoopbackBrowser();
		closers.push(() => browser.close());
		return {
			browser,
			origin: site.origin,
			requests: site.requests,
			releases: { A, B },
			deploy,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}
