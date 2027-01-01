const AUTHORED_ERROR_TAG = "AuthoredError";

/**
 * An error whose message this package or the binding frontend wrote, so it may reach
 * the caller as it is. A driver's message may not: it can name the host and port, and
 * `redactedError` in `sqlGuardrails.ts` replaces it.
 *
 * Three kinds of failure use it. A frontend's identity assertion does, because a
 * tenant-routing bug misreported as "the connection failed" costs hours. A refused
 * entry of `params` does, because the caller has to be told which entry it was and what
 * Postgres expects there. A statement that a tool call has no time left for does too.
 *
 * A TAGGED `Error`, not a subclass: the `_tag` discriminant is what
 * `redactedError` tests. It has to be a real `Error`, because `isAuthoredError` accepts
 * nothing else.
 */
interface AuthoredError extends Error {
	readonly _tag: typeof AUTHORED_ERROR_TAG;
}

/** Make an error whose message reaches the caller unchanged. */
export function authoredError(message: string): AuthoredError {
	return Object.assign(new Error(message), { _tag: AUTHORED_ERROR_TAG, name: AUTHORED_ERROR_TAG } as const);
}

/** Whether this package or the binding frontend wrote the error's message. */
export function isAuthoredError(err: unknown): err is AuthoredError {
	return err instanceof Error && "_tag" in err && err._tag === AUTHORED_ERROR_TAG;
}
