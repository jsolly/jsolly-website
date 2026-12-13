// An in-memory CliIO for driving the recipe tools' `main(argv, io)` entries:
// files live in a map keyed by URL, and output is kept line by line.
import type { CliIO } from "../../src/components/recipes/tools/cli.ts";

export interface MemoryCli {
	readonly io: CliIO;
	/** Every write, by file URL, in write order. */
	readonly written: Map<string, string>;
	readonly stdout: string[];
	readonly stderr: string[];
}

/**
 * Files hold `seed` (by URL) to begin with. A file the map lacks is read
 * through `fallback`, so a test can read the repository while every write
 * stays in memory; without one it is missing.
 */
export function memoryCli(
	seed: ReadonlyMap<URL, string> = new Map(),
	fallback: (file: URL) => Promise<string | null> = () => Promise.resolve(null),
): MemoryCli {
	const files = new Map([...seed].map(([file, text]) => [file.href, text]));
	const written = new Map<string, string>();
	const stdout: string[] = [];
	const stderr: string[] = [];
	const directoryOf = (directory: URL) =>
		directory.href.endsWith("/") ? directory.href : `${directory.href}/`;
	return {
		io: {
			files: {
				read: (file) => {
					const text = files.get(file.href);
					return text === undefined ? fallback(file) : Promise.resolve(text);
				},
				write: (file, text) => {
					files.set(file.href, text);
					written.set(file.href, text);
					return Promise.resolve();
				},
				list: (directory) => {
					const prefix = directoryOf(directory);
					return Promise.resolve(
						[...files.keys()]
							.filter(
								(href) =>
									href.startsWith(prefix) &&
									!href.slice(prefix.length).includes("/"),
							)
							.map((href) => href.slice(prefix.length)),
					);
				},
				realDirectory: (directory) =>
					Promise.resolve(new URL(directoryOf(directory))),
			},
			stdout: (line) => {
				stdout.push(line);
			},
			stderr: (line) => {
				stderr.push(line);
			},
		},
		written,
		stdout,
		stderr,
	};
}
