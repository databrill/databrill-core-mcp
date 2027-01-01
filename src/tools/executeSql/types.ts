import type { Schema } from "effect";
import type { SqlRow, TruncationCap } from "../../sqlGuardrails.ts";

export interface ExecuteSqlParams {
	readonly sql?: string | undefined;
	/** Values for `$1`, `$2`, … in `sql`, one entry per placeholder. */
	readonly params?: readonly Schema.Json[] | undefined;
	readonly limit?: number | undefined;
}

export interface ExecuteSqlResult {
	readonly meta: {
		/**
		 * The Postgres command tag (`SELECT`, `EXPLAIN`, `SHOW`, …), or `null` when
		 * the read stopped early at a cap and the tag was never received. It is what
		 * makes "this was a utility statement" visible to the caller without counting
		 * rows against a catalog.
		 */
		readonly command: string | null;
		readonly rowCount: number;
		/** The effective row cap for this call (the request's, or the default). */
		readonly limit: number;
		readonly byteLimit: number;
		/** The longest the statement may run. A hosted call with less time left than this gets a shorter limit. */
		readonly statementTimeoutMs: number;
		readonly isTruncated: boolean;
		/** Which cap truncated the result, or `null` when it is complete. */
		readonly truncatedBy: TruncationCap | null;
		/** Human-readable truncation notice, or `null` when the result is complete. */
		readonly notice: string | null;
	};
	readonly data: readonly SqlRow[];
}
