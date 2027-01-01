/**
 * How a metric loader reaches the database: every statement runs in a read-only transaction of its
 * own with a time limit.
 *
 * One transaction per statement, not one per loader. A transaction is one connection, so a shared one
 * would run a loader's concurrent statements one after another, and a statement that fails aborts its
 * transaction, so the fallbacks for a missing table or column could read nothing afterwards.
 *
 * A loader takes the injected connection as `pool` and uses it for nothing but these two functions.
 */

import { Effect } from "effect";
import type { CanonicalQueryRunner } from "@jsr/databrill__core-pg-kysely/canonical";
import type { Sql, TransactionSql } from "postgres";
import { runPostgresJsTransaction } from "./runPostgresJsTransaction.ts";
import { makeLimitedQueryRunner, redactedError, runLimitedStatement } from "./sqlGuardrails.ts";

/**
 * The longest one statement of a metric loader may run, in milliseconds. The login roles of the hosted server have the
 * same `statement_timeout`; the stdio server and the CLI connect as roles that may have none.
 */
export const LOADER_STATEMENT_TIMEOUT_MS = 60_000;

/**
 * Run one statement of a loader.
 *
 * @param pool - The injected connection.
 * @param statement - Issues the statement on the transaction it is given.
 * @returns The rows. A failure is redacted like that of a SQL tool and keeps the driver's error as its
 * cause; the transaction is rolled back before it is returned.
 */
export function runLoaderStatement<Rows>(
	pool: Sql,
	statement: (sql: TransactionSql) => PromiseLike<Rows>,
): Effect.Effect<Rows, Error> {
	return runPostgresJsTransaction(pool, "read only", (tx) =>
		runLimitedStatement(tx, LOADER_STATEMENT_TIMEOUT_MS, statement),
	).pipe(Effect.mapError(redactedError));
}

/** The runner a loader hands to `runCompiled` and the shared readers: each query is a {@link runLoaderStatement}. */
export function makeLoaderQueryRunner(pool: Sql): Effect.Effect<CanonicalQueryRunner> {
	return makeLimitedQueryRunner((statement) => runLoaderStatement(pool, statement));
}
