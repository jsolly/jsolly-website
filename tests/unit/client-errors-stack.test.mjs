import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "vitest";
import { CLIENT_ERROR_LOG } from "../../src/lib/client-error-constants.mjs";

const read = (name) =>
	JSON.parse(readFileSync(`config/aws/client-errors/${name}`, "utf8"));
const OWN_LOG_GROUP = /^\/jsolly-website\//u;

it("CloudFormation log group, stream, role and retention match runtime constants", () => {
	const template = read("template.json");
	const policy = read("stack-policy.json");
	const resources = template.Resources;
	const group = resources.ClientErrorLogGroup.Properties;
	assert.equal(group.LogGroupName, CLIENT_ERROR_LOG.logGroupName);
	assert.equal(
		resources.ClientErrorLogStream.Properties.LogStreamName,
		CLIENT_ERROR_LOG.logStreamName,
	);
	assert.equal(
		CLIENT_ERROR_LOG.roleArn,
		`arn:aws:iam::730335616323:role/${resources.ClientErrorWriterRole.Properties.RoleName}`,
	);
	assert.match(CLIENT_ERROR_LOG.logGroupName, OWN_LOG_GROUP);
	for (const id of ["ClientErrorLogGroup", "ClientErrorLogStream"]) {
		assert.equal(resources[id].DeletionPolicy, "Retain");
		assert.equal(resources[id].UpdateReplacePolicy, "Retain");
	}
	assert.ok(
		policy.Statement.some(
			(statement) =>
				statement.Effect === "Deny" &&
				statement.Resource.includes("LogicalResourceId/ClientErrorLogGroup") &&
				statement.Resource.includes("LogicalResourceId/ClientErrorLogStream"),
		),
	);
});
