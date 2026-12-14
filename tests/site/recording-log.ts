import type { Logger } from "../../monitoring/check-accessibility.ts";

/** One call a recording log received: its level and message, then any details. */
type LoggedLine = readonly [
	level: "info" | "error",
	message: string,
	...details: unknown[],
];

interface RecordingLog {
	readonly log: Logger;
	/** Every call, in order. */
	readonly lines: LoggedLine[];
}

/** A Logger that keeps every call it receives, in order. */
export function recordingLog(): RecordingLog {
	const lines: LoggedLine[] = [];
	return {
		lines,
		log: {
			info: (line) => {
				lines.push(["info", line]);
			},
			error: (message, ...details) => {
				lines.push(["error", message, ...details]);
			},
		},
	};
}
