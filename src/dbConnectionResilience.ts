import { Duration, Effect, Exit, Option } from "effect";

const MAX_CAUSE_CHAIN_DEPTH = 5;
const MAX_ATTEMPTS = 5;

const RETRIABLE_ERROR_CODES = [
	"ECONNRESET",
	"ECONNREFUSED",
	"ETIMEDOUT",
	"EPIPE",
	"ENOTFOUND",
	"ENETUNREACH",
	"EAI_AGAIN",
	// postgres.js raises this when its `connect_timeout` option fires before the
	// TCP handshake completes — distinct from the Node syscall `ETIMEDOUT`.
	"CONNECT_TIMEOUT",
	// PostgreSQL refuses a login with this while it starts up ("the database system is starting up").
	"57P03",
];

const RETRIABLE_MESSAGES = [
	"Connection terminated",
	"Connection lost",
	"Connection timeout",
	"socket hang up",
	"Client has encountered a connection error",
];

/** The codes of an error and of its `cause` chain, outermost first. */
function getErrorCodes(error: unknown): readonly string[] {
	const codes: string[] = [];
	let current: unknown = error;
	for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH; depth++) {
		if (current === null || current === undefined || typeof current !== "object") {
			break;
		}
		if ("code" in current && typeof current.code === "string") {
			codes.push(current.code);
		}
		if (!("cause" in current)) {
			break;
		}
		current = current.cause;
	}
	return codes;
}

function getErrorCode(error: unknown): string | undefined {
	return getErrorCodes(error)[0];
}

/**
 * Returns true if the error is a transient connection failure that the caller
 * should retry. Walks the `cause` chain so a Node syscall code (e.g. ECONNRESET)
 * attached to the underlying connection error is detected even when wrapped in
 * a `DbError`. Every code of the chain counts, not only the outermost: when an
 * open connection is reset, postgres.js raises `CONNECTION_CLOSED`, which is not
 * retriable alone, with the `ECONNRESET` as its `cause`.
 */
export function isRetriableError(error: unknown): boolean {
	if (!(error instanceof Error)) {
		return false;
	}

	if (getErrorCodes(error).some((code) => RETRIABLE_ERROR_CODES.includes(code))) {
		return true;
	}

	if (RETRIABLE_MESSAGES.some((msg) => error.message.toLowerCase().includes(msg.toLowerCase()))) {
		return true;
	}

	return false;
}

/**
 * Returns true if the error indicates the target table does not exist
 * (SQLSTATE `42P01`, `undefined_table`). Walks the `cause` chain, so the code
 * survives the `DbError` wrapping applied by the query runners. Deliberately
 * no message fallback: messages like `column "x" of relation "y" does not
 * exist` (SQLSTATE 42703, schema drift) must NOT match — a CREATE TABLE IF
 * NOT EXISTS retry cannot fix those.
 */
export function isTableMissingError(error: unknown): boolean {
	return getErrorCode(error) === "42P01";
}

/**
 * Returns true if the error is a unique-constraint (or primary-key) violation,
 * SQLSTATE `23505`. Use it where a duplicate is a MEANINGFUL outcome the caller
 * turns into its own message — registering a connector for a store the workspace
 * already has, say — rather than an internal database failure.
 *
 * An error raised in an effect and rejected by `Effect.runPromise` (or by
 * `dbRunTransaction`) arrives as itself, with its `code` and `cause` chain, so
 * the plain walk finds the SQLSTATE behind any number of run boundaries.
 *
 * Deliberately no message fallback: "duplicate key value violates unique
 * constraint" is Postgres prose, not an API, and matching it would also match a
 * message that merely quotes a nested error.
 */
export function isUniqueViolationError(error: unknown): boolean {
	return getErrorCode(error) === "23505";
}

/**
 * Returns true if the error indicates an INSERT was rejected because no
 * partition exists for the row's partition key value.
 */
export function isPartitionMissingError(error: Error): boolean {
	return error.message.includes("no partition of relation") && error.message.includes("found for row");
}

/**
 * Wraps an effect with retry-on-transient-error semantics. Makes up to
 * `MAX_ATTEMPTS` attempts with exponential backoff (capped at 5s) when
 * `isRetriableError` returns true; non-retriable failures propagate immediately.
 *
 * `canRepeat` is asked after a retriable failure. A transaction uses it to repeat
 * only its opening, never statements that may have run.
 */
export function withConnectionRetry<T, E extends Error, R>(
	effect: Effect.Effect<T, E, R>,
	options?: { readonly canRepeat: () => boolean },
): Effect.Effect<T, E, R> {
	const canRepeat = options?.canRepeat ?? (() => true);

	return Effect.uninterruptibleMask((restore) =>
		Effect.gen(function* () {
			for (let attempt = 1; ; attempt++) {
				// Read the exit outside the interruptible region. When an interruption skips a handler such as `catchIf`,
				// Effect drops the failures from the cause, and a cancelled transaction would lose its rollback's error.
				const exit = yield* Effect.exit(restore(effect));
				const failure = Exit.findErrorOption(exit);
				if (Option.isNone(failure) || !isRetriableError(failure.value) || !canRepeat()) {
					return yield* exit;
				}
				yield* Effect.logWarning(`Database connection retry attempt ${attempt}: ${failure.value.message}`);

				// Exponential backoff
				const delay = Math.min(100 * Math.pow(2, attempt), 5000);
				yield* restore(Effect.sleep(Duration.millis(delay)));

				if (attempt >= MAX_ATTEMPTS) {
					return yield* exit;
				}
			}
		}),
	);
}
