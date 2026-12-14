// The shapes of the two files the built-site smoke reads back: the build's
// release.json and the journal the runner writes beside its receipt.
import { z } from "zod";

export const releaseFile = z.object({ sha: z.string() });
export const journalFile = z.object({
	contexts: z.array(
		z.object({
			context: z.number(),
			serviceWorkers: z.string(),
			pages: z.number(),
		}),
	),
	entries: z.array(
		z.object({ context: z.number(), source: z.string(), event: z.string() }),
	),
});
