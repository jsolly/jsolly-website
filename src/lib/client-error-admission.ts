import { createHmac } from "node:crypto";
import limits from "../../config/security/client-error-limits.json" with {
	type: "json",
};
import type { Admission, ClientErrorReport } from "./client-error-server.js";
import { ERROR_REPORT_ORIGIN } from "./error-categories.js";
import type { Logger } from "./ports.js";

/** One Vercel Firewall counter check, as `@vercel/firewall`'s `checkRateLimit` makes it. */
export type RateLimitCheck = (
	rateLimitId: string,
	options: {
		readonly headers: Readonly<Record<string, string>>;
		readonly rateLimitKey: string;
		readonly timeout: number;
	},
) => Promise<{
	readonly rateLimited: boolean;
	readonly error?: "not-found" | "blocked";
}>;

const UNAVAILABLE = "client-error-admission-unavailable";
// Only the site's own host leaves the receiver: no visitor header or address.
const COUNTER_HEADERS = Object.freeze({
	host: new URL(ERROR_REPORT_ORIGIN).host,
});
const MIN_SECRET_LENGTH = 32;

/**
 * Admission over distributed firewall counters, never process-local maps or
 * visitor identifiers. Counter keys are HMACs under `bucketSecret`, so the
 * secret never leaves the receiver and no public request can predict a key.
 * Every failure is `unavailable` and one structured `log.error` line: a
 * missing or short secret (logged once), a missing rule, a blocked check, a
 * timeout or any provider error.
 */
export function createClientErrorAdmission({
	checkRateLimit,
	bucketSecret,
	log,
}: {
	readonly checkRateLimit: RateLimitCheck;
	readonly bucketSecret: string | undefined;
	readonly log: Logger;
}): (report: ClientErrorReport) => Promise<Admission> {
	if (bucketSecret === undefined || bucketSecret.length < MIN_SECRET_LENGTH) {
		let logged = false;
		return () => {
			if (!logged) {
				logged = true;
				log.error(
					JSON.stringify({
						event: UNAVAILABLE,
						reason: "missing-or-short-bucket-secret",
					}),
				);
			}
			return Promise.resolve("unavailable");
		};
	}
	const counter = (rateLimitId: string, scope: readonly string[]) =>
		checkRateLimit(rateLimitId, {
			headers: COUNTER_HEADERS,
			rateLimitKey: createHmac("sha256", bucketSecret)
				.update(JSON.stringify(scope))
				.digest("hex"),
			timeout: limits.timeoutMs,
		});
	const unavailable = (stage: string, error: string) => {
		log.error(JSON.stringify({ event: UNAVAILABLE, stage, error }));
		return "unavailable" as const;
	};
	return async (report) => {
		try {
			// One bucket shared by all source IPs and function instances in a region.
			const budget = await counter(limits.ingestion.id, [
				"ingestion",
				"production",
			]);
			if (budget.error) return unavailable("ingestion", budget.error);
			if (budget.rateLimited) return "limited";
			// A probe must prove a new write, even when another smoke just ran.
			// It still consumes the same ingestion budget as every browser report.
			if (report.level === "info") return "allow";
			const duplicate = await counter(limits.duplicate.id, [
				"duplicate",
				report.category,
				report.page,
			]);
			if (duplicate.error) return unavailable("duplicate", duplicate.error);
			return duplicate.rateLimited ? "duplicate" : "allow";
		} catch (error) {
			// Only the error's name is logged: its message can carry provider detail.
			return unavailable(
				"exception",
				error instanceof Error ? error.name : typeof error,
			);
		}
	};
}
