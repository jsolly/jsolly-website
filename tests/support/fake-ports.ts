// In-memory implementations of the ports in src/lib/ports.ts, for driving
// production code through its real seams without real time, storage or logs.
import type {
	Clock,
	Deadline,
	KeyValueStore,
	Logger,
	Timers,
} from "../../src/lib/ports.ts";

export interface FakeTime extends Clock, Timers {
	/** Signals that abort with a `TimeoutError` once fake time passes their delay. */
	readonly deadline: Deadline;
	/**
	 * Moves time forward by `ms`, firing every timer that falls due in order
	 * and settling the work each one starts before the next fires.
	 */
	advance(ms: number): Promise<void>;
	/** Timers started and neither fired nor cancelled. */
	readonly pending: number;
}

interface Scheduled {
	readonly at: number;
	readonly callback: () => void;
}

/** Lets every promise chain already started run to completion. */
export const settle = () =>
	new Promise<void>((resolve) => {
		setImmediate(resolve);
	});

export function createFakeTime(start = 0): FakeTime {
	let now = start;
	let nextId = 0;
	const queue = new Map<number, Scheduled>();
	const due = (until: number) => {
		let found: [number, Scheduled] | undefined;
		for (const entry of queue) {
			if (entry[1].at <= until && (!found || entry[1].at < found[1].at))
				found = entry;
		}
		return found;
	};
	const after: Timers["after"] = (delayMs, callback) => {
		if (!(Number.isFinite(delayMs) && delayMs >= 0))
			throw new RangeError(`Timer delay must be finite and >= 0: ${delayMs}`);
		const id = nextId;
		nextId += 1;
		queue.set(id, { at: now + delayMs, callback });
		return () => {
			queue.delete(id);
		};
	};
	return {
		now: () => now,
		after,
		deadline(delayMs) {
			const controller = new AbortController();
			after(delayMs, () => {
				controller.abort(
					new DOMException("The deadline passed.", "TimeoutError"),
				);
			});
			return controller.signal;
		},
		async advance(ms) {
			const end = now + ms;
			await settle();
			for (let next = due(end); next; next = due(end)) {
				const [id, { at, callback }] = next;
				queue.delete(id);
				now = at;
				callback();
				// biome-ignore lint/performance/noAwaitInLoops: each timer's work settles before the next timer fires.
				await settle();
			}
			now = end;
		},
		get pending() {
			return queue.size;
		},
	};
}

/** One call a recording log received: its level and message, then any details. */
export type LoggedLine = readonly [
	level: "info" | "error",
	message: string,
	...details: unknown[],
];

export interface RecordingLog {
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

/** The messages logged at `level`, in order, as a command-line entry prints them. */
export function messagesAt(
	lines: readonly LoggedLine[],
	level: LoggedLine[0],
): string[] {
	return lines.flatMap(([logged, message]) =>
		logged === level ? [message] : [],
	);
}

/** Storage in memory, holding `seed` to begin with, as a tab's earlier document left it. */
export function memoryStore(
	seed: Readonly<Record<string, string>> = {},
): KeyValueStore {
	const entries = new Map(Object.entries(seed));
	return {
		getItem: (key) => entries.get(key) ?? null,
		setItem: (key, value) => {
			entries.set(key, value);
		},
		removeItem: (key) => {
			entries.delete(key);
		},
	};
}

/**
 * A response body holding `text`, as fetch would stream it, but readable
 * within microtasks: no I/O, so fake time alone decides when a read ends.
 */
export function bodyOf(text: string): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);
	return new ReadableStream({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

const insecure = (): never => {
	throw new DOMException("The operation is insecure.", "SecurityError");
};

/** Storage as a browser exposes it when the visitor blocks site data. */
export const blockedStore: KeyValueStore = {
	getItem: insecure,
	setItem: insecure,
	removeItem: insecure,
};
