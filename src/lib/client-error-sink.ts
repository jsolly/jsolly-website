import {
	type CloudWatchLogsClientConfig,
	PutLogEventsCommand,
	type PutLogEventsCommandOutput,
} from "@aws-sdk/client-cloudwatch-logs";
import type { AwsCredentialsProviderInit } from "@vercel/oidc-aws-credentials-provider";
import { CLIENT_ERROR_LOG } from "./client-error-constants.js";
import type { ClientErrorReport } from "./client-error-server.js";
import type { Clock, Deadline } from "./ports.js";

/** One `PutLogEvents` call, as `CloudWatchLogsClient#send` makes it. */
export type SendLogEvents = (
	command: PutLogEventsCommand,
	options: { readonly abortSignal: AbortSignal },
) => Promise<PutLogEventsCommandOutput>;

/** Federated credentials for `init`, as `awsCredentialsProvider` returns them. */
export type FederateCredentials = (
	init: AwsCredentialsProviderInit,
) => NonNullable<CloudWatchLogsClientConfig["credentials"]>;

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

class ClientErrorForwardTimeout extends Error {
	override readonly name = "ClientErrorForwardTimeout";
	constructor(ms: number) {
		super(`Client-error forward exceeded ${ms} ms`);
	}
}

// CloudWatch can accept the call yet drop the event (for example a timestamp
// outside its window); that is a failed write, not a recorded report.
class ClientErrorEventRejected extends Error {
	override readonly name = "ClientErrorEventRejected";
	constructor() {
		super("CloudWatch rejected the client-error event");
	}
}

/**
 * One structured line. An error report takes the shape shared-infra's enricher
 * reads, `message` plus top-level `error: { name, message }`; the forwarding
 * probe is an info line the `{ $.level = "error" }` metric pattern never counts.
 * Only validated fields reach it: a fixed category, its fixed text, a published
 * route, and, for a classified recipe registration failure, that failure's
 * cause name and canonical cause message.
 */
function logLine(report: ClientErrorReport): string {
	const { level, category, page, message } = report;
	if (level === "info") {
		return JSON.stringify({ level, message, context: { category, page } });
	}
	const { cause } = report;
	return JSON.stringify({
		level,
		message: `Client error reported on ${page}`,
		context: cause
			? { category, page, causeName: cause.name, causeMessage: cause.message }
			: { category, page },
		error: {
			name: category,
			message: cause ? `${message} ${cause.name}: ${cause.message}` : message,
		},
	});
}

// Settles as `pending` does, or rejects once `signal` aborts. The send saw the
// same signal, so a stalled write is cancelled rather than left running after
// the handler has answered 502.
function beforeDeadline<T>(
	pending: Promise<T>,
	signal: AbortSignal,
	ms: number,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const expire = () => reject(new ClientErrorForwardTimeout(ms));
		if (signal.aborted) {
			expire();
			return;
		}
		signal.addEventListener("abort", expire, { once: true });
		void pending
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", expire));
	});
}

/**
 * Writes each report as one event stamped by `clock`, under one
 * `deadline(8000)` signal for the whole forward. A failed, late or dropped
 * write rejects, so the handler answers 502.
 */
export function createCloudWatchRecorder({
	send,
	clock,
	deadline,
}: {
	readonly send: SendLogEvents;
	readonly clock: Clock;
	readonly deadline: Deadline;
}): (report: ClientErrorReport) => Promise<void> {
	return async (report) => {
		const command = new PutLogEventsCommand({
			logGroupName: CLIENT_ERROR_LOG.logGroupName,
			logStreamName: CLIENT_ERROR_LOG.logStreamName,
			logEvents: [{ timestamp: clock.now(), message: logLine(report) }],
		});
		const signal = deadline(FORWARD_DEADLINE_MS);
		const result = await beforeDeadline(
			send(command, { abortSignal: signal }),
			signal,
			FORWARD_DEADLINE_MS,
		);
		if (result.rejectedLogEventsInfo) throw new ClientErrorEventRejected();
	};
}

/**
 * The production client's configuration: Vercel production OIDC federates
 * into the stack's write-only role, the credential exchange may retry once,
 * and the write never does.
 */
export function productionClientConfig(
	federate: FederateCredentials,
): CloudWatchLogsClientConfig {
	return {
		region: CLIENT_ERROR_LOG.region,
		maxAttempts: 1,
		requestHandler: REQUEST_HANDLER,
		credentials: federate({
			roleArn: CLIENT_ERROR_LOG.roleArn,
			clientConfig: {
				region: CLIENT_ERROR_LOG.region,
				maxAttempts: 2,
				requestHandler: REQUEST_HANDLER,
			},
		}),
	};
}
