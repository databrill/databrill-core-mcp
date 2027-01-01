/**
 * Mount every tool from the contract onto an MCP `Server`. This is the library
 * entry point: the stdio frontend (bin/stdio.ts) and the hosted frontend both
 * call this. They differ in how `getSql` resolves the connection
 * (registry-selected local credential vs OAuth→wsid→pooled target DB), and the
 * hosted frontend also supplies `submitFeedback`, bound to its verified user.
 *
 * When a `WorkspaceDirectory` is passed, each data tool gains a required `wsid`
 * argument (enum of the configured workspaces) and a `listWorkspaces` discovery
 * tool is exposed. `getSql` receives the call's arguments so it can route to the
 * right workspace connection, PLUS the calling tool's declared `access` kind so it
 * can route a write tool to a different connection than a read tool. Arguments alone
 * cannot express that, and deciding it by tool NAME outside `registerTools` is exactly what
 * the declared access kind exists to prevent. Frontends with one connection ignore the
 * parameter. The directory carries no `database` field, so its keys and
 * `wsids`/`multiWorkspace` are recomputed on every `tools/list` call rather than
 * cached at registration time — a hosted session's workspace set can change mid-session.
 * A workspace-scoped frontend can instead pass `options.discoveryDirectory` with
 * no routing directory to expose `listWorkspaces` without a `wsid` tool argument.
 *
 * Every result and every error of a call leaves through `toolResponse.ts`, which limits their size.
 */

import { Effect, Result } from "effect";
import { runEffectPromiseExit } from "./effectCompat.ts";
import { exitValue, tryOrOperationError } from "./effectErrors.ts";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
	type CallToolRequest,
	CallToolRequestSchema,
	type CallToolResult,
	ListToolsRequestSchema,
	type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import type { Sql } from "postgres";
import {
	resolveWorkspace,
	SQL_FEATURE,
	SQL_WRITE_FEATURE,
	summarizeConfig,
	type WorkspaceDirectory,
	type WorkspaceFeatures,
	workspaceHasFeature,
} from "./workspaceRegistry.ts";
import { tools } from "./contract.ts";
import type { McpTool, McpToolAccess } from "./contract.ts";
import { ToolCallRemainingMs } from "./ToolCallRemainingMs.ts";
import { untilDeadline } from "./untilDeadline.ts";
import type { McpToolHooks } from "./toolHooks.ts";
import {
	completedToolResponse,
	describeCommittedWrite,
	failedToolResponse,
	rejectWithBoundedError,
	type ToolResponse,
} from "./toolResponse.ts";

export type { McpToolAccess } from "./contract.ts";
export type { McpToolHooks } from "./toolHooks.ts";

const LIST_WORKSPACES = "listWorkspaces";
const LIST_WORKSPACES_NARROWING_ADVICE =
	"This tool has no way to narrow the request. An operator can provide a connection with fewer workspaces.";
/** Shared name for registration and hosted control-operation classification. */
export const SUBMIT_FEEDBACK_TOOL = "submitFeedback";

/** A hosted frontend binds the authenticated sender before exposing this capability. */
export interface SubmitFeedback {
	/** Longest message, after trimming, that the frontend's feedback command accepts. */
	readonly maxMessageLength: number;
	readonly submit: (message: string) => Effect.Effect<{ readonly feedbackId: string }, Error>;
}

const feedbackTool = (maxMessageLength: number) => ({
	name: SUBMIT_FEEDBACK_TOOL,
	description:
		"Send feedback about DataBrill (an idea, or something that could work better) as the signed-in user. " +
		"Submit only feedback the user asks to send. To get help with a problem, the user opens Contact support " +
		"from Help in DataBrill.",
	inputSchema: {
		type: "object",
		properties: {
			message: {
				type: "string",
				description: `Feedback message, 1–${maxMessageLength} characters after trimming.`,
			},
		},
		required: ["message"],
		additionalProperties: false,
	},
});

/** The MCP answer to a call: the response of its work, or a tool error when the work failed in time. */
function answer(work: Effect.Effect<ToolResponse, Error>, access: McpToolAccess): Effect.Effect<ToolResponse, Error> {
	return Effect.catch(work, (error) => Effect.fromResult(failedToolResponse(error, access)));
}

/** How a frontend that limits and counts running tool calls follows one of them. */
export interface ToolCallTracking {
	/**
	 * Milliseconds until the call must stop; 0 or less once it is overdue. An overdue call starts no statement, and
	 * its running statement is ended by PostgreSQL. It answers with an error once its work has ended.
	 */
	readonly remainingMs: () => number;
	/** Aborting it ends the call before its next statement. */
	readonly signal: AbortSignal;
	/** Runs once, with the connection `getSql` chose, before the call sends anything on it. */
	readonly onConnection: (sql: Sql) => void;
	/** Runs once, when the call and all its database work have ended, whatever the outcome. */
	readonly onSettled: () => void;
}

/** What a binding frontend needs to know about a tool BEFORE it dispatches the call. */
export interface McpToolInfo {
	readonly access: McpToolAccess;
	/** True for the general SQL surface — the tools behind the `sql` or `sqlWrite` feature flag. */
	readonly isSql: boolean;
}

/**
 * Tool name → its access kind and whether it belongs to the SQL surface, derived
 * from the SAME `tools` array `registerTools` iterates, so the two can never
 * disagree.
 *
 * Exported from THIS module rather than `contract.ts` on purpose: the hosted app's
 * boundary scan pins the set of mcp-local modules `apps/mcp` may import to exactly
 * `workspaceRegistry.ts` and `registerTools.ts`, and the hosted planner needs each planned
 * call's access kind before dispatch. Frozen so a consumer cannot mutate the
 * registry's own view of itself.
 */
export const toolInfoByName: Readonly<Record<string, McpToolInfo>> = Object.freeze(
	Object.fromEntries(
		tools.map((tool) => [
			tool.name,
			Object.freeze({
				access: tool.access ?? "read",
				isSql: isSqlTool(tool),
			}),
		]),
	),
);

/** Whether a tool belongs to the general SQL surface, from its DECLARED feature flag. */
function isSqlTool(tool: McpTool): boolean {
	return tool.feature === SQL_FEATURE || tool.feature === SQL_WRITE_FEATURE;
}

export interface RegisterToolsOptions {
	/** Registers feedback without requiring a tenant SQL connection. */
	readonly submitFeedback?: SubmitFeedback;
	/** Directory exposed by `listWorkspaces` without adding workspace selection to data tools. */
	readonly discoveryDirectory?: WorkspaceDirectory;
	/** Feature flags for a workspace-scoped frontend with no directory. */
	readonly fixedFeatures?: WorkspaceFeatures;
	/**
	 * Per-call hooks, resolved from the same inputs as `getSql`. Frontends with a
	 * workspace-scoped connection omit it and every hook is a no-op.
	 */
	readonly getHooks?: (args: Record<string, unknown>, access: McpToolAccess) => McpToolHooks;
	/**
	 * Called when a tool call starts, before anything else of it runs. A failure ends the call at once. It returns
	 * its failures and never throws: the response limit does not cover an error it throws. A frontend that omits it
	 * gives calls no deadline; each statement still has its own time limit.
	 */
	readonly beginCall?: (requestId: RequestId) => Result.Result<ToolCallTracking, Error>;
}

/** Add a required `wsid` enum property to a tool's input schema (non-destructively). */
function withWsid(inputSchema: Record<string, unknown>, wsids: string[]): Record<string, unknown> {
	const rawProperties = inputSchema["properties"];
	const properties: Record<string, unknown> =
		typeof rawProperties === "object" && rawProperties !== null
			? Object.fromEntries(Object.entries(rawProperties))
			: {};
	properties["wsid"] = {
		type: "string",
		enum: wsids,
		description:
			"Workspace id (wsid). Required on every call to this tool. Call listWorkspaces to see the options.",
	};
	const schema: Record<string, unknown> = { ...inputSchema, properties };
	const raw = inputSchema["required"];
	const required: unknown[] = Array.isArray(raw) ? [...raw] : [];
	schema["required"] = required.includes("wsid") ? required : [...required, "wsid"];
	return schema;
}

function eligibleWsids(tool: McpTool, config: WorkspaceDirectory): string[] {
	if (tool.feature === undefined) {
		return Object.keys(config.workspaces);
	}
	return Object.values(config.workspaces)
		.filter((workspace) => workspaceHasFeature(workspace, tool.feature ?? ""))
		.map((workspace) => workspace.wsid);
}

function isVisible(
	tool: McpTool,
	config: WorkspaceDirectory | null | undefined,
	options: RegisterToolsOptions,
): boolean {
	if (tool.feature === undefined) {
		return true;
	}
	if (config === null || config === undefined) {
		return options.fixedFeatures?.[tool.feature] === true;
	}
	return eligibleWsids(tool, config).length > 0;
}

function isAllowedForCall(
	tool: McpTool,
	args: Record<string, unknown>,
	config: WorkspaceDirectory | null | undefined,
	options: RegisterToolsOptions,
): boolean {
	if (!isVisible(tool, config, options)) {
		return false;
	}
	if (tool.feature === undefined || config === null || config === undefined) {
		return true;
	}
	const feature = tool.feature;
	return Result.match(resolveWorkspace(config, args), {
		onSuccess: (workspace) => workspaceHasFeature(workspace, feature),
		// Let the connection resolver report invalid explicit workspace selection.
		onFailure: () => true,
	});
}

export function registerTools(
	server: Server,
	getSql: (
		args: Record<string, unknown>,
		access: McpToolAccess,
	) => Effect.Effect<Sql, Error> | Result.Result<Sql, Error>,
	config?: WorkspaceDirectory | null,
	options: RegisterToolsOptions = {},
): Result.Result<void, Error> {
	return tryOrOperationError(() => {
		const discoveryDirectory = config ?? options.discoveryDirectory;
		server.setRequestHandler(ListToolsRequestSchema, () =>
			Result.getOrThrowWith(
				tryOrOperationError(() => {
					const listed = tools
						.filter((tool) => isVisible(tool, config, options))
						.map((tool) => ({
							name: tool.name,
							description: tool.description,
							inputSchema: config
								? withWsid(tool.inputSchema, eligibleWsids(tool, config))
								: tool.inputSchema,
						}));
					if (options.submitFeedback) {
						listed.push(feedbackTool(options.submitFeedback.maxMessageLength));
					}
					if (discoveryDirectory) {
						listed.unshift({
							name: LIST_WORKSPACES,
							description:
								"List the configured client workspaces (wsid, label, merchants and the countries each sells in). " +
								(config
									? "Use it to pick the explicit `wsid` required by every data tool."
									: "The connector URL fixes the active workspace; data tools need no `wsid` argument."),
							inputSchema: { type: "object", properties: {}, additionalProperties: false },
						});
					}
					return { tools: listed };
				}),
				(error) => error,
			),
		);

		server.setRequestHandler(
			CallToolRequestSchema,
			(req: CallToolRequest, extra: { readonly requestId: RequestId; readonly signal: AbortSignal }) => {
				if (options.beginCall === undefined) {
					return runEffectPromiseExit(dispatch(req, null), { signal: extra.signal })
						.then(exitValue)
						.catch(rejectWithBoundedError);
				}
				const begun = options.beginCall(extra.requestId);
				if (Result.isFailure(begun)) {
					return rejectWithBoundedError(begun.failure);
				}
				const call = begun.success;
				const signal = AbortSignal.any([extra.signal, call.signal]);
				// An aborted call has no time left. A loader's statement that still waits for a connection reads this
				// when its turn comes, because the interruption cannot take it out of the driver's queue.
				const remainingMs = () => (signal.aborted ? 0 : call.remainingMs());
				return runEffectPromiseExit(
					Effect.provideService(dispatch(req, call), ToolCallRemainingMs, remainingMs),
					{ signal },
				)
					.finally(call.onSettled)
					.then(exitValue)
					.catch(rejectWithBoundedError);
			},
		);

		function dispatch(req: CallToolRequest, call: ToolCallTracking | null): Effect.Effect<CallToolResult, Error> {
			return Effect.gen(function* () {
				const args = req.params.arguments ?? {};

				if (discoveryDirectory && req.params.name === LIST_WORKSPACES) {
					const work = Effect.suspend(() =>
						Effect.fromResult(
							completedToolResponse(
								summarizeConfig(discoveryDirectory),
								"read",
								LIST_WORKSPACES_NARROWING_ADVICE,
							),
						),
					);
					return yield* answer(untilDeadline(work, null), "read");
				}

				if (req.params.name === SUBMIT_FEEDBACK_TOOL && options.submitFeedback) {
					const { maxMessageLength, submit } = options.submitFeedback;
					const work = Effect.gen(function* () {
						const raw = args["message"];
						if (
							typeof raw !== "string" ||
							raw.trim().length === 0 ||
							raw.trim().length > maxMessageLength
						) {
							return yield* Effect.fail(
								new Error(`Feedback must contain 1–${maxMessageLength} characters after trimming`),
							);
						}
						// Its requests cannot be cancelled, so an aborted call waits for them before it counts as settled.
						const result = yield* Effect.uninterruptible(submit(raw.trim()));
						return yield* Effect.fromResult(completedToolResponse(result, "write"));
					});
					return yield* answer(
						untilDeadline(work, () => "The feedback was submitted, so do not send it again."),
						"write",
					);
				}

				const tool = tools.find((t) => t.name === req.params.name);
				if (tool === undefined || !isAllowedForCall(tool, args, config, options)) {
					return yield* Effect.fail(new Error(`Unknown tool: ${req.params.name}`));
				}
				const access = tool.access ?? "read";
				const work = Effect.gen(function* () {
					const resolve = yield* Effect.fromResult(tryOrOperationError(() => getSql(args, access)));
					const sql = yield* Result.isResult(resolve) ? Effect.fromResult(resolve) : resolve;
					call?.onConnection(sql);
					const hooks = yield* Effect.fromResult(tryOrOperationError(() => options.getHooks?.(args, access)));
					const result = yield* tool.run(args, sql, hooks);
					return yield* Effect.fromResult(completedToolResponse(result, access, tool.narrowingAdvice));
				});
				return yield* answer(untilDeadline(work, access === "write" ? describeCommittedWrite : null), access);
			});
		}
	});
}
