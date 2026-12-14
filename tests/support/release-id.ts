import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";

/** `text` as a release id; throws when it is not a full lowercase SHA. */
export function releaseId(text: string): ReleaseId {
	if (!isReleaseId(text)) throw new Error(`${text} is not a release id`);
	return text;
}
