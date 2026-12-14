// Web Locks in memory, granted as a window's `navigator.locks` grants them:
// in request order, any number of shared holders or one exclusive holder at a
// time, each lock held until its callback settles. A request still waiting
// when its signal aborts rejects with the signal's reason and its callback
// never runs; aborting once the lock is granted changes nothing.
import { settle } from "./fake-ports.ts";

export interface FakeLocks extends Pick<LockManager, "request"> {
	/** Resolves once no lock is held or waited for, and the work that holders' answers start has run. */
	idle(): Promise<void>;
}

interface Waiting {
	readonly name: string;
	readonly mode: LockMode;
	readonly grant: () => void;
}

export function createFakeLocks(): FakeLocks {
	const held = new Map<string, LockMode[]>();
	const queue: Waiting[] = [];
	const idleWaiters: (() => void)[] = [];

	const grantable = ({ name, mode }: Waiting) => {
		const holders = held.get(name) ?? [];
		return (
			holders.length === 0 ||
			(mode === "shared" && holders.every((holder) => holder === "shared"))
		);
	};

	function grantWaiting() {
		// Requests for one name are granted in order: a later one never overtakes.
		const blocked = new Set<string>();
		for (const waiting of [...queue]) {
			if (blocked.has(waiting.name) || !grantable(waiting)) {
				blocked.add(waiting.name);
				continue;
			}
			queue.splice(queue.indexOf(waiting), 1);
			held.set(waiting.name, [...(held.get(waiting.name) ?? []), waiting.mode]);
			waiting.grant();
		}
		if (queue.length === 0 && held.size === 0)
			for (const resolve of idleWaiters.splice(0)) void settle().then(resolve);
	}

	function release(name: string, mode: LockMode) {
		const holders = held.get(name) ?? [];
		const remaining = holders.toSpliced(holders.indexOf(mode), 1);
		if (remaining.length) held.set(name, remaining);
		else held.delete(name);
		grantWaiting();
	}

	return {
		request<Result>(
			name: string,
			optionsOrCallback: LockOptions | LockGrantedCallback<Result>,
			grantedCallback?: LockGrantedCallback<Result>,
		): Promise<Awaited<Result>> {
			const options =
				typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
			const callback =
				typeof optionsOrCallback === "function"
					? optionsOrCallback
					: grantedCallback;
			if (!callback) throw new TypeError("A lock request needs a callback.");
			if (options.ifAvailable || options.steal)
				throw new TypeError("The fake locks grant only waiting requests.");
			const { mode = "exclusive", signal } = options;
			if (signal?.aborted) return Promise.reject(signal.reason);
			const answer = Promise.withResolvers<Awaited<Result>>();
			const onAbort = () => {
				const index = queue.indexOf(waiting);
				if (index === -1) return;
				queue.splice(index, 1);
				answer.reject(signal?.reason);
				grantWaiting();
			};
			const waiting: Waiting = {
				name,
				mode,
				grant() {
					signal?.removeEventListener("abort", onAbort);
					// As in a browser, the callback runs once the request returns.
					void Promise.resolve()
						.then(() => Promise.resolve(callback({ name, mode })))
						.then(answer.resolve, answer.reject)
						.finally(() => release(name, mode));
				},
			};
			signal?.addEventListener("abort", onAbort);
			queue.push(waiting);
			grantWaiting();
			return answer.promise;
		},
		idle() {
			if (queue.length === 0 && held.size === 0) return settle();
			return new Promise((resolve) => {
				idleWaiters.push(resolve);
			});
		},
	};
}
