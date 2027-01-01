import { Context } from "effect";

/**
 * How many milliseconds the running tool call has left, read each time a statement starts. Zero or
 * negative once the call is overdue.
 *
 * A frontend that limits a whole call supplies it through `RegisterToolsOptions.beginCall`. A direct
 * import, the CLI and the stdio server limit each statement only, so by default there is no end.
 */
export const ToolCallRemainingMs: Context.Reference<() => number> = Context.Reference(
	"databrill-core-mcp/ToolCallRemainingMs",
	{ defaultValue: () => () => Number.POSITIVE_INFINITY },
);
