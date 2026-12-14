// The repository's Vercel functions and middleware as Vercel's Node builder
// ships them: it traces each entry's relative imports, compiles every traced
// TypeScript file on its own to a .js file beside its path, copies other
// files as they are, and rewrites no import specifier. A specifier that names
// a .ts file therefore names a file the deployment does not have, and the
// function fails at its first request with ERR_MODULE_NOT_FOUND.
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

/** Files the build writes, gitignored, which a deployment has and a checkout may not. */
const GENERATED: Readonly<Record<string, string>> = {
	// A one-page stand-in for the route manifest `astro build` writes.
	"src/generated/route-manifest.js":
		'export const routes = ["/"];\nexport const markdownRoutes = [["/", "index.md"]];\n',
};

const COMPILED = /\.(?:ts|mts)$/u;
const JS_NAME = /\.js$/u;

/** One traced file: compiled alone when it is TypeScript, else copied as it is. */
function shipped(path: string, source: string): string {
	if (!COMPILED.test(path)) return source;
	return ts.transpileModule(source, {
		fileName: path,
		compilerOptions: {
			module: ts.ModuleKind.ESNext,
			target: ts.ScriptTarget.ES2023,
			// The project's setting: a value import is kept even when unused.
			verbatimModuleSyntax: true,
		},
	}).outputText;
}

/** The relative specifiers a shipped module imports when it runs. */
function relativeImports(code: string): string[] {
	return ts
		.preProcessFile(code, true, true)
		.importedFiles.map(({ fileName }) => fileName)
		.filter((specifier) => specifier.startsWith("."));
}

/**
 * The source file a specifier reaches, as the tracer finds it: the file it
 * names, or the .ts source of a .js name the checkout keeps as TypeScript.
 */
function traced(root: string, from: string, specifier: string): string {
	const path = relative(root, resolve(root, dirname(from), specifier));
	if (Object.hasOwn(GENERATED, path) || existsSync(join(root, path)))
		return path;
	const source = path.replace(JS_NAME, ".ts");
	if (source !== path && existsSync(join(root, source))) return source;
	throw new Error(`${from} imports ${specifier}, which names no file.`);
}

/**
 * Ships `entries` (paths relative to `root`) and everything they import into
 * `out` as Vercel's Node builder does, with `root`'s package.json and
 * node_modules beside them. Resolves to the shipped path of each entry.
 */
export async function shipFunctions(
	root: string,
	entries: readonly string[],
	out: string,
): Promise<string[]> {
	const seen = new Set<string>();
	async function ship(path: string): Promise<void> {
		if (seen.has(path)) return;
		seen.add(path);
		const code =
			GENERATED[path] ??
			shipped(path, await readFile(join(root, path), "utf8"));
		const target = join(out, path.replace(COMPILED, ".js"));
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, code);
		if (path.endsWith(".json")) return;
		await Promise.all(
			relativeImports(code).map((specifier) =>
				ship(traced(root, path, specifier)),
			),
		);
	}
	await Promise.all(entries.map(ship));
	await writeFile(
		join(out, "package.json"),
		await readFile(join(root, "package.json")),
	);
	await symlink(join(root, "node_modules"), join(out, "node_modules"), "dir");
	return entries.map((entry) => entry.replace(COMPILED, ".js"));
}
