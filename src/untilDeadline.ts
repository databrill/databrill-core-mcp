import { Effect } from "effect";
import { ToolCallRemainingMs } from "./ToolCallRemainingMs.ts";
import { describeOverdueFailure, overdueToolResponse, type ToolResponse } from "./toolResponse.ts";

/**
 * Run the work of a tool call until the call's deadline. An overdue call always gets an error response, which names the
 * time limit. Work that fails in time fails this too. The fiber that runs this ends only after interrupted work has
 * cleaned up, its database work included.
 *
 * @param work - Produces the call's response.
 * @param describeEffect - `null` for work that only reads, which the deadline interrupts. Work that changes something
 * is not interrupted, because nothing could then say whether the change happened. This describes the change for the
 * error, from the response, when the work succeeded after the deadline. Its text has to fit the response limit.
 */
export function untilDeadline(
	work: Effect.Effect<ToolResponse, Error>,
	describeEffect: ((response: ToolResponse) => string) | null,
): Effect.Effect<ToolResponse, Error> {
	return Effect.gen(function* () {
		const remainingMs = yield* ToolCallRemainingMs;
		if (remainingMs() <= 0) {
			return overdueToolResponse("The tool was not run.");
		}
		const stopped = overdueToolResponse("The tool was stopped and returned no result.");
		const access = describeEffect === null ? "read" : "write";
		const answered = Effect.matchEffect(work, {
			onFailure: (error) =>
				remainingMs() <= 0
					? Effect.succeed(overdueToolResponse(describeOverdueFailure(error, access)))
					: Effect.fail(error),
			onSuccess: (response) => {
				if (remainingMs() > 0) {
					return Effect.succeed(response);
				}
				return Effect.succeed(
					describeEffect === null ? stopped : overdueToolResponse(describeEffect(response)),
				);
			},
		});
		if (describeEffect !== null) {
			return yield* answered;
		}
		return yield* Effect.timeoutOrElse(answered, {
			duration: remainingMs(),
			orElse: () => Effect.succeed(stopped),
		});
	});
}
