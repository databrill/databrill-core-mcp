import type { Sql } from "postgres";
import { SQL_FEATURE } from "../../workspaceRegistry.ts";
import { SUPPORTED_TABLE_NAME_RULE } from "../../tableNames.ts";
import type { McpToolHooks } from "../../toolHooks.ts";
import { describeTable } from "./load.ts";
import type { DescribeTableParams } from "./types.ts";

// No `schema` property, deliberately: the lookup is scoped to the connection's
// own schema search list and must not be pointable at another tenant's schema.
const inputSchema = {
	type: "object",
	properties: {
		table: {
			type: "string",
			description:
				"Bare table name, byte-for-byte as listTables reports it (case-sensitive). Bare means there " +
				"is no schema argument — do not add a schema qualifier and do not quote the name yourself. " +
				`The name is used exactly as given, never trimmed or rewritten. ${SUPPORTED_TABLE_NAME_RULE}`,
		},
	},
	required: ["table"],
	additionalProperties: false,
} as const;

function parseParams(args: Record<string, unknown>): DescribeTableParams {
	return { table: typeof args["table"] === "string" ? args["table"] : undefined };
}

export const describeTableTool = {
	name: "describeTable",
	feature: SQL_FEATURE,
	access: "read" as const,
	description:
		"Describe one table in this workspace's own schema: column names, data types, nullability and " +
		"defaults, in ordinal order. Table and column comments are not returned. Takes a bare table name — " +
		"there is no schema argument, so it can only describe the caller's own schema. Use listTables to find the " +
		"name and pass it back unchanged; every name listTables reports is accepted here. " +
		`A name outside the supported domain is refused rather than reported missing. ${SUPPORTED_TABLE_NAME_RULE}`,
	inputSchema,
	narrowingAdvice:
		"This tool describes one table and has no way to narrow the request further. Ask the operator of this " +
		"connection.",
	run: (args: Record<string, unknown>, sql: Sql, hooks?: McpToolHooks) =>
		describeTable(parseParams(args), sql, hooks),
};
