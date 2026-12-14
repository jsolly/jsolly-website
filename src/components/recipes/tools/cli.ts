// What the recipe command-line tools share: file helpers that take URLs, since
// each tool resolves its paths from its own module and never from the cwd, and
// the runner that turns a tool's result into the process exit code.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isMissingFile } from "../../../lib/missing-file.js";

/** 0 when the tool succeeded or found nothing to report; 1 when it found a problem. */
export type ExitCode = 0 | 1;

/** The file's text, or null when no file exists there. */
export async function readOptional(file: URL): Promise<string | null> {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		if (isMissingFile(error)) return null;
		throw error;
	}
}

/** The file's text; a missing file is an error that names it. */
export async function readRequired(file: URL): Promise<string> {
	const text = await readOptional(file);
	if (text === null) throw new Error(`Missing ${fileURLToPath(file)}`);
	return text;
}

/** The file's JSON value, still unchecked; a missing file is an error that names it. */
export async function readJson(file: URL): Promise<unknown> {
	return JSON.parse(await readRequired(file));
}

/** Replaces the file's text, creating its directory first. */
export async function writeText(file: URL, text: string): Promise<void> {
	await mkdir(dirname(fileURLToPath(file)), { recursive: true });
	await writeFile(file, text);
}

/** JSON as the repository formats it: tab-indented, with a final newline. */
export const jsonText = (value: unknown): string =>
	`${JSON.stringify(value, null, "\t")}\n`;

/**
 * Runs a tool with this process's arguments and exits with the code it
 * returns. Output lines go to stdout, diagnostics to stderr. A failure prints
 * only its message, never a stack, cause or input echo, and exits 1.
 */
export async function runCli(
	tool: (argv: readonly string[]) => Promise<ExitCode> | ExitCode,
): Promise<void> {
	try {
		process.exitCode = await tool(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
