import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { checkRateLimit } from "@vercel/firewall";
import { awsCredentialsProvider } from "@vercel/oidc-aws-credentials-provider";
import { routes } from "../src/generated/route-manifest.js";
import { createClientErrorAdmission } from "../src/lib/client-error-admission.js";
import { createClientErrorHandler } from "../src/lib/client-error-server.js";
import {
	createCloudWatchRecorder,
	productionClientConfig,
} from "../src/lib/client-error-sink.js";
import { nodeClock, nodeDeadline } from "../src/lib/node-ports.js";

// The Vercel production function: the one place the receiver meets the
// platform, its Secret, the firewall counters, CloudWatch and the clock.
const logs = new CloudWatchLogsClient(
	productionClientConfig(awsCredentialsProvider),
);

export default {
	fetch: createClientErrorHandler({
		paths: new Set(routes),
		admit: createClientErrorAdmission({
			checkRateLimit,
			bucketSecret: process.env.CLIENT_ERROR_BUCKET_SECRET,
			log: console,
		}),
		record: createCloudWatchRecorder({
			send: (command, options) => logs.send(command, options),
			clock: nodeClock,
			deadline: nodeDeadline,
		}),
		log: console,
	}),
};
