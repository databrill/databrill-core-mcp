import { Effect, Result, Schema } from "effect";
import type { Sql } from "postgres";
import { SQL_FEATURE } from "../../workspaceRegistry.ts";
import type { McpToolHooks } from "../../toolHooks.ts";
import { executeSql } from "./execute.ts";
import { DEFAULT_ROW_LIMIT, MAX_RESULT_BYTES, MAX_ROW_LIMIT, STATEMENT_TIMEOUT_MS } from "../../sqlGuardrails.ts";
import { SQL_PARAMS_PROPERTY, SqlParamsArgs } from "../../sqlParams.ts";
import type { ExecuteSqlParams } from "./types.ts";

// No `timeout` property, deliberately: the per-call statement timeout is a
// validated constant in `sqlGuardrails.ts` and is never caller-controlled.
const inputSchema = {
	type: "object",
	properties: {
		sql: {
			type: "string",
			description:
				"Exactly ONE read-only SQL statement. Stacked statements are rejected by Postgres. " +
				"The connection is read-only: any write fails with a privilege error.",
		},
		params: SQL_PARAMS_PROPERTY,
		limit: {
			type: "integer",
			minimum: 1,
			maximum: MAX_ROW_LIMIT,
			default: DEFAULT_ROW_LIMIT,
			description:
				`Maximum rows to return (default ${DEFAULT_ROW_LIMIT}, maximum ${MAX_ROW_LIMIT}). ` +
				"A larger request is rejected rather than clamped.",
		},
	},
	required: ["sql"],
	additionalProperties: false,
} as const;

function parseParams(args: Record<string, unknown>): Result.Result<ExecuteSqlParams, Error> {
	return Result.map(Schema.decodeUnknownResult(SqlParamsArgs)(args), ({ params }) => ({
		sql: typeof args["sql"] === "string" ? args["sql"] : undefined,
		params,
		limit: typeof args["limit"] === "number" ? args["limit"] : undefined,
	}));
}

export const executeSqlTool = {
	name: "executeSql",
	feature: SQL_FEATURE,
	access: "read" as const,
	description:
		"Run one read-only SQL statement against this workspace's own database and return the rows. " +
		"Pass values in params and write $1, $2, … for them in sql; quoted literals work too. " +
		"Use listTables and describeTable first to discover the schema. EXPLAIN is supported and returns " +
		"the plan as rows (one row per plan line, or a single parsed row with FORMAT JSON), as are SHOW " +
		"and other statements that return rows without modifying data. Runs in a READ ONLY transaction " +
		`with a statement timeout of at most ${STATEMENT_TIMEOUT_MS}ms; results are capped by row count and by ` +
		`the ${MAX_RESULT_BYTES}-byte size of the compact JSON response (metadata included), and the ` +
		"result says explicitly when and why it was truncated. meta.command reports the Postgres " +
		"command tag of the statement that ran, or null when a cap stopped the read before the tag arrived. " +
		"It applies no metric logic: the load* tools, inventoryPacing and salesDropDiagnosis apply " +
		"report-specific rules (halo attribution, per-marketplace grain, report deduplication) that a query " +
		"over the same raw report tables does not.",
	inputSchema,
	run: (args: Record<string, unknown>, sql: Sql, hooks?: McpToolHooks) =>
		Effect.flatMap(Effect.fromResult(parseParams(args)), (params) => executeSql(params, sql, hooks)),
};
