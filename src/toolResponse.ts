/**
 * The last step of every tool call: turn its result or its error into the response the client receives, and refuse
 * one whose text is longer than `MAX_RESULT_BYTES`.
 *
 * A response is delivered whole or not at all. An oversized one is replaced by a small JSON object that says so, with
 * `isError: true` and no part of the data, so that nobody reads it as an empty or a complete answer. A tool that can
 * return a useful part of its answer limits its own rows before it gets here, as the SQL tools do. The error of an
 * overdue call stays a sentence that names the server's time limit, and leaves out only the text that would not fit.
 *
 * The limit bounds what is delivered. It does not bound the memory or the database work spent on producing it.
 *
 * The notices are constants. They hold no argument, label, SQL or value from the result or the error.
 */

import { Result } from "effect";
import type { McpToolAccess } from "./contract.ts";
import { encodeToolResult, MAX_RESULT_BYTES, type TruncationCap } from "./sqlGuardrails.ts";

/** What the client receives for a tool call: one text. A `type`, because the SDK's result type has an index signature. */
export type ToolResponse = {
	content: [{ type: "text"; text: string }];
	isError?: true;
};

/** What the client receives, as JSON text, in place of a response that cannot be delivered. */
type ToolRefusal =
	| {
			readonly error: "RESULT_TOO_LARGE";
			readonly meta: ByteLimitMeta & { readonly toolCompleted: true };
	  }
	| {
			readonly error: "ERROR_TEXT_TOO_LARGE";
			readonly meta: ByteLimitMeta;
	  };

interface ByteLimitMeta {
	readonly byteLimit: number;
	readonly isTruncated: true;
	readonly truncatedBy: Extract<TruncationCap, "bytes">;
	readonly notice: string;
}

const GENERIC_NARROWING_ADVICE = "Narrow the request with the tool's own filters and call it again.";

const COMPLETED_WRITE_NOTICE =
	"The operation completed. Only the delivery of its result failed, and the whole result was left out. " +
	"Do not repeat the call, which would run the operation again.";

const RESULT_TOO_LARGE_NOTICE =
	`The whole result was left out because its JSON text exceeds the limit of ${MAX_RESULT_BYTES} bytes. ` +
	"This is not an empty answer.";

const FAILED_WRITE_NOTICE =
	`The call failed, and its error text was left out because it exceeds the limit of ${MAX_RESULT_BYTES} bytes. ` +
	"It is not known here whether the write took effect. Establish that before any repeat of the call.";

const FAILED_READ_NOTICE = `The call failed, and its error text was left out because it exceeds the limit of ${MAX_RESULT_BYTES} bytes.`;

const PROTOCOL_ERROR_MESSAGE = `The message of this error was left out because it exceeds the limit of ${MAX_RESULT_BYTES} bytes.`;

const COMMITTED_WRITE = "The write was committed, so do not run it again.";

const encoder = new TextEncoder();

/**
 * The response of a call whose tool completed: the result as compact JSON, or a refusal when that text is over the
 * limit.
 *
 * @param result - What the tool returned
 * @param access - The tool's declared access. After a completed write the refusal forbids repeating the call
 * @param narrowingAdvice - How to ask this tool for a smaller answer
 */
export function completedToolResponse(
	result: object,
	access: McpToolAccess,
	narrowingAdvice: string = GENERIC_NARROWING_ADVICE,
): Result.Result<ToolResponse, Error> {
	return Result.flatMap(encodeToolResult(result), (text) => {
		if (exceedsByteLimit(text)) {
			return refusalResponse({
				error: "RESULT_TOO_LARGE",
				meta: {
					byteLimit: MAX_RESULT_BYTES,
					isTruncated: true,
					truncatedBy: "bytes",
					toolCompleted: true,
					notice:
						access === "write" ? COMPLETED_WRITE_NOTICE : `${RESULT_TOO_LARGE_NOTICE} ${narrowingAdvice}`,
				},
			});
		}
		return Result.succeed({ content: [{ type: "text", text }] });
	});
}

/**
 * The response of a call that failed in time: `Error: ` and the message, or a refusal when that text is over the limit.
 *
 * @param error - Why the call failed
 * @param access - The tool's declared access. After a failed write the refusal says that its outcome is unknown
 */
export function failedToolResponse(error: Error, access: McpToolAccess): Result.Result<ToolResponse, Error> {
	const text = errorText(error.message);
	if (exceedsByteLimit(text)) {
		return refusalResponse({
			error: "ERROR_TEXT_TOO_LARGE",
			meta: {
				byteLimit: MAX_RESULT_BYTES,
				isTruncated: true,
				truncatedBy: "bytes",
				notice: access === "write" ? FAILED_WRITE_NOTICE : FAILED_READ_NOTICE,
			},
		});
	}
	return Result.succeed({ content: [{ type: "text", text }], isError: true });
}

/**
 * The response of an overdue call: an error that names the time limit and then says what happened to the call.
 *
 * Its text is not measured here. An `outcome` that holds a result or a message comes from `describeCommittedWrite` or
 * `describeOverdueFailure`, which leave out what would not fit.
 */
export function overdueToolResponse(outcome: string): ToolResponse {
	return { content: [{ type: "text", text: overdueText(outcome) }], isError: true };
}

/** What the error of an overdue write says once the write was committed: its result too, where that fits. */
export function describeCommittedWrite(response: ToolResponse): string {
	const outcome = `${COMMITTED_WRITE} Its result: ${response.content[0].text}`;
	return fitsOverdueError(outcome)
		? outcome
		: `${COMMITTED_WRITE} Its result is too long to return in this error, so it was left out.`;
}

/** What the error of an overdue call says when the call failed: the message, or where that does not fit, a notice. */
export function describeOverdueFailure(error: Error, access: McpToolAccess): string {
	if (fitsOverdueError(error.message)) {
		return error.message;
	}
	return access === "write" ? FAILED_WRITE_NOTICE : FAILED_READ_NOTICE;
}

/**
 * Reject a call that has no tool response, such as one to an unknown tool. The SDK sends the error's message to the
 * client as a protocol error without limiting its size, so an error whose message is over the limit is replaced by a
 * constant one.
 */
export function rejectWithBoundedError(error: Error): never {
	throw exceedsByteLimit(error.message) ? new Error(PROTOCOL_ERROR_MESSAGE) : error;
}

function refusalResponse(refusal: ToolRefusal): Result.Result<ToolResponse, Error> {
	return Result.map(encodeToolResult(refusal), (text) => ({ content: [{ type: "text", text }], isError: true }));
}

function errorText(message: string): string {
	return `Error: ${message}`;
}

function overdueText(outcome: string): string {
	return errorText(`The tool call reached the server's time limit. ${outcome}`);
}

function fitsOverdueError(outcome: string): boolean {
	return !exceedsByteLimit(overdueText(outcome));
}

function exceedsByteLimit(text: string): boolean {
	return encoder.encode(text).length > MAX_RESULT_BYTES;
}
