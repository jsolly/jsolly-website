import { createHmac } from "node:crypto";
import { checkRateLimit } from "@vercel/firewall";
import limits from "../../config/security/client-error-limits.json" with {
	type: "json",
};
import type { Admission, ClientErrorReport } from "./client-error-server.js";
import { ERROR_REPORT_ORIGIN } from "./error-categories.js";

const UNAVAILABLE = "client-error-admission-unavailable";
// Only the site's own host leaves the receiver: no visitor header or address.
const COUNTER_HEADERS = Object.freeze({
	host: new URL(ERROR_REPORT_ORIGIN).host,
});
const MIN_SECRET_LENGTH = 32;

// The project's Secret, read once when the function loads.
const bucketSecret = process.env.CLIENT_ERROR_BUCKET_SECRET;
let missingSecretLogged = false;

function unavailable(stage: string, error: string): "unavailable" {
	console.error(JSON.stringify({ event: UNAVAILABLE, stage, error }));
	return "unavailable";
}

/**
 * Admission over distributed Vercel Firewall counters, never process-local
 * maps or visitor identifiers. Counter keys are HMACs under the
 * `CLIENT_ERROR_BUCKET_SECRET` Secret, so the secret never leaves the receiver
 * and no public request can predict a key. Every failure is `unavailable` and
 * one structured `console.error` line: a missing or short secret (logged
 * once), a missing rule, a blocked check, a timeout or any provider error.
 */
export async function admitClientError(
	report: ClientErrorReport,
): Promise<Admission> {
	if (bucketSecret === undefined || bucketSecret.length < MIN_SECRET_LENGTH) {
		if (!missingSecretLogged) {
			missingSecretLogged = true;
			console.error(
				JSON.stringify({
					event: UNAVAILABLE,
					reason: "missing-or-short-bucket-secret",
				}),
			);
		}
		return "unavailable";
	}
	const counter = (rateLimitId: string, scope: readonly string[]) =>
		checkRateLimit(rateLimitId, {
			headers: COUNTER_HEADERS,
			rateLimitKey: createHmac("sha256", bucketSecret)
				.update(JSON.stringify(scope))
				.digest("hex"),
			timeout: limits.timeoutMs,
		});
	try {
		// One bucket shared by all source IPs and function instances in a region.
		const budget = await counter(limits.ingestion.id, [
			"ingestion",
			"production",
		]);
		if (budget.error) return unavailable("ingestion", budget.error);
		if (budget.rateLimited) return "limited";
		// A probe must prove a new write, even when another sanity check just ran.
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
}
