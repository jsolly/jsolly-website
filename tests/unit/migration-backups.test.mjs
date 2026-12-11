import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";

const CONFIG_DIR = "config/aws/migration-backups";
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function checkMigrationBackups(template, policy) {
	const resources = template.Resources;
	if (
		!resources ||
		Object.keys(resources).sort(byCodeUnit).join(",") !==
			"BackupBucket,BackupBucketPolicy"
	) {
		throw new Error(
			"Review any resource addition, removal or logical ID change",
		);
	}
	for (const resource of Object.values(resources)) {
		if (
			resource.DeletionPolicy !== "Retain" ||
			resource.UpdateReplacePolicy !== "Retain"
		) {
			throw new Error("Backup resources must remain retained");
		}
	}
	const bucket = resources.BackupBucket.Properties;
	if (
		bucket.BucketName?.["Fn::Sub"] !==
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal CloudFormation Fn::Sub expression
		"blogthedata-backups-${AWS::AccountId}"
	) {
		throw new Error("Do not rename or recreate the existing bucket");
	}
	if (bucket.ObjectLockEnabled !== true) {
		throw new Error("Object Lock must stay enabled");
	}
	if (bucket.VersioningConfiguration?.Status !== "Enabled") {
		throw new Error("Versioning must stay enabled");
	}
	const retention = bucket.ObjectLockConfiguration;
	if (
		retention?.ObjectLockEnabled !== "Enabled" ||
		retention.Rule?.DefaultRetention?.Mode !== "GOVERNANCE" ||
		retention.Rule?.DefaultRetention?.Days !== 30
	) {
		throw new Error("Keep existing retention protections");
	}
	const pab = bucket.PublicAccessBlockConfiguration ?? {};
	for (const key of [
		"BlockPublicAcls",
		"IgnorePublicAcls",
		"BlockPublicPolicy",
		"RestrictPublicBuckets",
	]) {
		if (pab[key] !== true) {
			throw new Error("Keep all public-access blocks enabled");
		}
	}
	const rules = bucket.LifecycleConfiguration?.Rules;
	const [rule] = Array.isArray(rules) ? rules : [];
	if (
		rules?.length !== 1 ||
		rule.Id !== "ArchiveMigrationRecovery" ||
		rule.Status !== "Enabled" ||
		rule.Prefix !== "migrations/2026-10-02T1742Z/recovery-bundle.tar.gz" ||
		rule.ExpirationInDays !== undefined ||
		rule.Transitions?.length !== 1 ||
		rule.Transitions[0].TransitionInDays !== 0 ||
		rule.Transitions[0].StorageClass !== "DEEP_ARCHIVE"
	) {
		throw new Error(
			"Only the reviewed archive transition is allowed; no expiration",
		);
	}
	const protectedIds = Object.keys(resources)
		.map((name) => `LogicalResourceId/${name}`)
		.sort(byCodeUnit)
		.join(",");
	const denies = (policy.Statement ?? []).filter(
		(statement) => statement.Effect === "Deny",
	);
	const hasDeny = denies.some(
		(statement) =>
			[...(statement.Resource ?? [])].sort(byCodeUnit).join(",") ===
				protectedIds &&
			[...(statement.Action ?? [])].sort(byCodeUnit).join(",") ===
				"Update:Delete,Update:Replace" &&
			statement.Principal === "*",
	);
	if (!hasDeny) {
		throw new Error(
			"Stack policy must deny replacement and deletion of both resources",
		);
	}
}

describe("migration backup stack contract", () => {
	const committedTemplate = () =>
		JSON.parse(readFileSync(`${CONFIG_DIR}/template.json`, "utf8"));
	const committedPolicy = () =>
		JSON.parse(readFileSync(`${CONFIG_DIR}/stack-policy.json`, "utf8"));

	it("accepts the committed archive and retention configuration", () => {
		assert.doesNotThrow(() =>
			checkMigrationBackups(committedTemplate(), committedPolicy()),
		);
	});
});
