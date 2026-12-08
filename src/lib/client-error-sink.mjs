import {
	CloudWatchLogsClient,
	PutLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import { awsCredentialsProvider } from "@vercel/oidc-aws-credentials-provider";
import { CLIENT_ERROR_LOG } from "./client-error-constants.mjs";

// Per-attempt limits for both the STS credential exchange and the write. The Logs
// write gets one attempt: PutLogEvents is not idempotent, so a retry after a slow
// but successful write would count one report twice toward the alarm.
const REQUEST_HANDLER = Object.freeze({
	connectionTimeout: 1000,
	requestTimeout: 2000,
	throwOnRequestTimeout: true,
});
// The whole forward, credentials included, ends before the function's 10 s limit,
// so a stall becomes a logged 502 rather than a killed invocation.
const FORWARD_DEADLINE_MS = 8000;

/**
 * One structured line. An error report takes the shape shared-infra's enricher
 * reads, `message` plus top-level `error: { name, message }`; the forwarding
 * probe is an info line the `{ $.level = "error" }` metric filter never counts.
 * Only validated fields reach it: a fixed category, its fixed text, a published
 * route, and, for a classified recipe registration failure, that failure's
 * cause name and canonical cause message.
 */
export function clientErrorLogLine({
	level,
	category,
	page,
	message,
	causeName,
	causeMessage,
}) {
	if (level === "error")
		return JSON.stringify({
			level,
			message: `Client error reported on ${page}`,
			context: causeName
				? { category, page, causeName, causeMessage }
				: { category, page },
			error: {
				name: category,
				message: causeName
					? `${message} ${causeName}: ${causeMessage}`
					: message,
			},
		});
	if (level === "info")
		return JSON.stringify({ level, message, context: { category, page } });
	// Never guess a shape: a report without a known level would silently miss the alarm.
	throw new TypeError(`Unknown client-error report level: ${String(level)}`);
}

// Rejects at the deadline and aborts the in-flight request, so a stalled write is
// cancelled rather than left running after the handler has answered 502. The
// request starts first: if it throws synchronously, no timer is ever armed.
function withDeadline(start, ms) {
	const controller = new AbortController();
	const pending = start(controller.signal);
	let timer;
	const deadline = new Promise((_, reject) => {
		timer = setTimeout(() => {
			const late = new Error(`Client-error forward exceeded ${ms} ms`);
			late.name = "ClientErrorForwardTimeout";
			controller.abort(late);
			reject(late);
		}, ms);
	});
	return Promise.race([pending, deadline]).finally(() => clearTimeout(timer));
}

export function createCloudWatchRecorder({
	client,
	now = Date.now,
	deadlineMs = FORWARD_DEADLINE_MS,
}) {
	return async (report) => {
		const result = await withDeadline(
			(abortSignal) =>
				client.send(
					new PutLogEventsCommand({
						logGroupName: CLIENT_ERROR_LOG.logGroupName,
						logStreamName: CLIENT_ERROR_LOG.logStreamName,
						logEvents: [
							{ timestamp: now(), message: clientErrorLogLine(report) },
						],
					}),
					{ abortSignal },
				),
			deadlineMs,
		);
		// CloudWatch can accept the call yet drop the event (for example a timestamp
		// outside its window); that is a failed write, not a recorded report.
		if (result?.rejectedLogEventsInfo) {
			const rejected = new Error("CloudWatch rejected the client-error event");
			rejected.name = "ClientErrorEventRejected";
			throw rejected;
		}
	};
}

/** Vercel production OIDC federates into the stack's write-only role. */
export function productionClient({
	credentialsProvider = awsCredentialsProvider,
} = {}) {
	return new CloudWatchLogsClient({
		region: CLIENT_ERROR_LOG.region,
		maxAttempts: 1,
		requestHandler: REQUEST_HANDLER,
		credentials: credentialsProvider({
			roleArn: CLIENT_ERROR_LOG.roleArn,
			clientConfig: {
				region: CLIENT_ERROR_LOG.region,
				maxAttempts: 2,
				requestHandler: REQUEST_HANDLER,
			},
		}),
	});
}
