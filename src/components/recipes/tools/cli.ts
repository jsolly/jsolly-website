// The I/O every recipe command-line tool shares, and its Node binding. A tool
// exports `main(argv, io)`, which reaches files and output only through `io`,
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
import type { Clock, Deadline, Timers } from "../../../lib/ports.ts";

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

export interface CliIO {
	readonly files: Files;
	/** Writes one line of output. */
	stdout(line: string): void;
	/** Writes one line of diagnostics. */
	stderr(line: string): void;
}

/** 0 when the tool succeeded or found nothing to report; 1 when it found a problem. */
export type ExitCode = 0 | 1;

/** A tool's entry: it returns the process exit code and throws only on failure. */
export type CliMain<IO extends CliIO> = (
	argv: readonly string[],
	io: IO,
) => Promise<ExitCode> | ExitCode;

/** The file's text; a missing file is an error that names it. */
export async function readRequired(files: Files, file: URL): Promise<string> {
	const text = await files.read(file);
	if (text === null) throw new Error(`Missing ${fileURLToPath(file)}`);
	return text;
}

/** JSON text's value, still unchecked. */
export function parseJson(text: string): unknown {
	const value: unknown = JSON.parse(text);
	return value;
}

/** The file's JSON value, still unchecked; a missing file is an error that names it. */
export async function readJson(files: Files, file: URL): Promise<unknown> {
	return parseJson(await readRequired(files, file));
}

/** JSON as the repository formats it: tab-indented, with a final newline. */
export const jsonText = (value: unknown): string =>
	`${JSON.stringify(value, null, "\t")}\n`;

const isMissingFile = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "ENOENT";

export const nodeCliIO: CliIO = {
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
	stdout: (line) => {
		process.stdout.write(`${line}\n`);
	},
	stderr: (line) => {
		process.stderr.write(`${line}\n`);
	},
};

/** Wall-clock time from the system clock. */
export const nodeClock: Clock = Date;

/** Deadlines on Node's own timeout queue; a pending one never holds the process open. */
export const nodeDeadline: Deadline = (delayMs) => AbortSignal.timeout(delayMs);

/** Timers on Node's own timeout queue. */
export const nodeTimers: Timers = {
	after(delayMs, callback) {
		const timer = setTimeout(callback, delayMs);
		return () => {
			clearTimeout(timer);
		};
	},
};

/**
 * Runs a tool's entry with this process's arguments. A failure prints only its
 * message, never a stack, cause or input echo, and exits 1.
 */
export async function runCli<IO extends CliIO>(
	main: CliMain<IO>,
	io: IO,
): Promise<void> {
	try {
		process.exitCode = await main(process.argv.slice(2), io);
	} catch (error) {
		io.stderr(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
