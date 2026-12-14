import type { PageAudit } from "../../monitoring/check-accessibility.ts";

/** Each page-viewport as `<width> <path>: <violated rule ids>`, in a stable order. */
export const findings = (results: readonly PageAudit[]) =>
	results
		.map(
			({ width, path, violations }) =>
				`${width} ${path}: ${violations.map(({ id }) => id).join(",")}`,
		)
		.sort((a, b) => a.localeCompare(b));
