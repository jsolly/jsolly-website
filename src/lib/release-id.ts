// A deployment's release identity, shared by the site update notice, the
// recipe app and the release-bound recipe downloads.

declare const releaseIdBrand: unique symbol;

/** A full 40-hex git commit SHA naming one deployment. */
export type ReleaseId = string & { readonly [releaseIdBrand]: true };

const FULL_SHA = /^[a-f0-9]{40}$/u;

export const isReleaseId = (value: unknown): value is ReleaseId =>
	typeof value === "string" && FULL_SHA.test(value);
