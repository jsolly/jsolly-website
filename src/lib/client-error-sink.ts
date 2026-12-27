import {
	CloudWatchLogsClient,
	PutLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import { awsCredentialsProvider } from "@vercel/oidc-aws-credentials-provider";
import type { ClientErrorReport } from "./client-error-server.js";

// The CloudWatch destination created by config/aws/client-errors/template.json.
// Keep role name, log group and log stream aligned with that template. The
// account and region are not template values: docs/client-errors.md creates the
// stack in exactly this account and region.
const CLIENT_ERROR_LOG = Object.freeze({
	region: "us-east-1",
	roleArn: "arn:aws:iam::730335616323:role/jsolly-website-client-errors",
	logGroupName: "/jsolly-website/client-errors",
	logStreamName: "vercel",
});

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
 * route, a sanitized cause when the browser sent one, a truncated User-Agent,
 * and the deployment that received the report.
 */
function logLine(report: ClientErrorReport): string {
	const { level, category, page, message } = report;
	if (level === "info") {
		return JSON.stringify({ level, message, context: { category, page } });
	}
	const { cause, diagnostics, userAgent, client, deployment } = report;
	const causeName = cause?.name ?? diagnostics?.causeName;
	const causeMessage = cause?.message ?? diagnostics?.causeMessage;
	const context = {
		category,
		page,
		...(causeName !== undefined ? { causeName } : {}),
		...(causeMessage !== undefined ? { causeMessage } : {}),
		...(diagnostics?.source !== undefined
			? { source: diagnostics.source }
			: {}),
		...(diagnostics?.line !== undefined ? { line: diagnostics.line } : {}),
		...(diagnostics?.column !== undefined
			? { column: diagnostics.column }
			: {}),
		...(diagnostics?.release !== undefined
			? { release: diagnostics.release }
			: {}),
		...(userAgent !== undefined ? { userAgent } : {}),
		...(client !== undefined ? { client } : {}),
		...(deployment !== undefined ? { deployment } : {}),
	};
	const detail =
		causeName !== undefined && causeMessage !== undefined
			? `${causeName}: ${causeMessage}`
			: (causeMessage ?? causeName);
	return JSON.stringify({
		level,
		message: `Client error reported on ${page}`,
		context,
		error: {
			name: category,
			message: detail === undefined ? message : `${message} ${detail}`,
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
		signal.addEventListener("abort", expire, { once: true });
		void pending
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", expire));
	});
}

// Vercel production OIDC federates into the stack's write-only role; the
// credential exchange may retry once, and the write never does.
const logs = new CloudWatchLogsClient({
	region: CLIENT_ERROR_LOG.region,
	maxAttempts: 1,
	requestHandler: REQUEST_HANDLER,
	credentials: awsCredentialsProvider({
		roleArn: CLIENT_ERROR_LOG.roleArn,
		clientConfig: {
			region: CLIENT_ERROR_LOG.region,
			maxAttempts: 2,
			requestHandler: REQUEST_HANDLER,
		},
	}),
});

/**
 * Writes `report` as one event stamped with the current time, under one
 * eight-second deadline for the whole forward. A failed, late or dropped
 * write rejects, so the handler answers 502.
 */
export async function recordClientError(
	report: ClientErrorReport,
): Promise<void> {
	const command = new PutLogEventsCommand({
		logGroupName: CLIENT_ERROR_LOG.logGroupName,
		logStreamName: CLIENT_ERROR_LOG.logStreamName,
		logEvents: [{ timestamp: Date.now(), message: logLine(report) }],
	});
	const signal = AbortSignal.timeout(FORWARD_DEADLINE_MS);
	const result = await beforeDeadline(
		logs.send(command, { abortSignal: signal }),
		signal,
		FORWARD_DEADLINE_MS,
	);
	if (result.rejectedLogEventsInfo) throw new ClientErrorEventRejected();
}
