// The I/O every recipe command-line tool shares, and its Node binding. A tool
// exports `main(argv, deps)`, which reaches files and output only through `deps`,
// and binds the Node values below only when Node runs it as the entry module.
import {
	mkdir,
	readdir,
	readFile,
	realpath,
	writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMissingFile } from "../../../lib/node-ports.ts";
import type { Logger } from "../../../lib/ports.ts";

/** Files by URL. Tools resolve every path from their own module, never the cwd. */
export interface Files {
	/** The file's text, or null when no file exists there. */
	read(file: URL): Promise<string | null>;
	/** Replaces the file's text, creating its directory first. */
	write(file: URL, text: string): Promise<void>;
	/** The entry names in a directory. */
	list(directory: URL): Promise<readonly string[]>;
	/** Creates the directory when needed and returns where it really is, with symlinks resolved. */
	realDirectory(directory: URL): Promise<URL>;
}

export interface CliDeps {
	readonly files: Files;
	/** Output lines go to `info`, diagnostics to `error`. */
	readonly log: Logger;
}

/** 0 when the tool succeeded or found nothing to report; 1 when it found a problem. */
export type ExitCode = 0 | 1;

/** A tool's entry: it returns the process exit code and throws only on failure. */
export type CliMain<Deps extends CliDeps> = (
	argv: readonly string[],
	deps: Deps,
) => Promise<ExitCode> | ExitCode;

/** The file's text; a missing file is an error that names it. */
export async function readRequired(files: Files, file: URL): Promise<string> {
	const text = await files.read(file);
	if (text === null) throw new Error(`Missing ${fileURLToPath(file)}`);
	return text;
}

/** The file's JSON value, still unchecked; a missing file is an error that names it. */
export async function readJson(files: Files, file: URL): Promise<unknown> {
	return JSON.parse(await readRequired(files, file));
}

/** JSON as the repository formats it: tab-indented, with a final newline. */
export const jsonText = (value: unknown): string =>
	`${JSON.stringify(value, null, "\t")}\n`;

export const nodeCliDeps: CliDeps = {
	files: {
		async read(file) {
			try {
				return await readFile(file, "utf8");
			} catch (error) {
				if (isMissingFile(error)) return null;
				throw error;
			}
		},
		async write(file, text) {
			await mkdir(dirname(fileURLToPath(file)), { recursive: true });
			await writeFile(file, text);
		},
		list: (directory) => readdir(directory),
		async realDirectory(directory) {
			await mkdir(directory, { recursive: true });
			return pathToFileURL(`${await realpath(directory)}/`);
		},
	},
	log: console,
};

/**
 * Runs a tool's entry with this process's arguments. A failure prints only its
 * message, never a stack, cause or input echo, and exits 1.
 */
export async function runCli<Deps extends CliDeps>(
	main: CliMain<Deps>,
	deps: Deps,
): Promise<void> {
	try {
		process.exitCode = await main(process.argv.slice(2), deps);
	} catch (error) {
		deps.log.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
