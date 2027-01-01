import { Result, Semaphore } from "effect";
/**
 * Connection helper. The tool logic never opens a connection itself — a `sql`
 * is injected by the frontend (CLI / stdio / hosted), so the same loaders run
 * against a registry-selected workspace DB (local) or a resolved target DB (hosted).
 *
 * `createSqlProvider` lazily pools one connection per explicitly named
 * workspace, and hands it back with no questions asked. Each registry entry must
 * carry that workspace's own credential.
 *
 * It does NOT check that the credential is the role it claims to be. A check that
 * read `current_user` and `search_path` stood here until 2026-09-04 and was
 * removed: the registry is the consumer's own hand-edited `databrill.config.json`,
 * so the only thing it could catch was that consumer misconfiguring their own
 * workspace — which shows up immediately as recognisably wrong data in a
 * workspace whose data they know. Do not reintroduce it.
 */

import { makePostgresJsTypes } from "@jsr/databrill__core-pg-kysely/canonical";
import { Cause, Effect, Exit, type Scope } from "effect";
import { causeIsEmpty, combineCauses } from "./effectCompat.ts";
import { tryOrOperationError, tryPromiseOrOperationError } from "./effectErrors.ts";
import postgres, { type Sql } from "postgres";
import { type Config, resolveWorkspace } from "./workspaceRegistry.ts";

/** Construct a postgres client synchronously; connection I/O begins with its first query. */
export function getSql(connectionString: string): Result.Result<Sql, Error> {
	return tryOrOperationError(() =>
		postgres(connectionString, {
			max: 5,
			idle_timeout: 30,
			connect_timeout: 10,
			types: makePostgresJsTypes(),
			transform: { undefined: null },
			// Otherwise the `describe` in `sqlParams.ts` leaves a named prepared statement on the
			// connection for each statement text, and a transaction pooler cannot serve named statements.
			prepare: false,
			// Supavisor before 2.10, in transaction mode, does not answer a query sent before the previous one on
			// that connection is answered.
			max_pipeline: 1,
			// Seconds between connection attempts while the database cannot be reached. postgres.js rejects every query
			// at once until they have passed, so with its own maximum of 20 seconds calls would go on failing that long
			// after the database is back.
			backoff: (retries) => Math.min(3 ** retries / 100, 1.5),
		}),
	);
}

export interface SqlProvider {
	/** Resolve explicit workspace arguments and lazily share its acquired pool. */
	getSqlForArgs(args: Record<string, unknown>): Effect.Effect<Sql, Error>;
	/** Close every pool; retain failed handles so a later call can retry. */
	endAll(): Effect.Effect<void, Error>;
}

/**
 * Build a connection provider. Connections are pooled per workspace and every
 * call is resolved from its explicit `wsid`.
 */
export function createSqlProvider(config: Config): SqlProvider {
	const pools = new Map<string, Sql>();
	const ownership = Semaphore.makeUnsafe(1);
	let closing: Effect.Effect<void, Error> | undefined;

	function endAll(): Effect.Effect<void, Error> {
		return Effect.uninterruptible(
			Effect.gen(function* () {
				if (closing !== undefined) {
					return yield* closing;
				}
				const attempt = yield* Effect.cached(
					ownership.withPermits(1)(
						Effect.gen(function* () {
							let failures: Cause.Cause<Error> = Cause.empty;
							for (const [wsid, sql] of pools) {
								const result = yield* Effect.exit(tryPromiseOrOperationError(() => sql.end()));
								if (Exit.isSuccess(result)) {
									pools.delete(wsid);
								} else {
									failures = combineCauses(failures, result.cause);
								}
							}
							if (!causeIsEmpty(failures)) {
								return yield* Effect.failCause(failures);
							}
						}),
					),
				);
				closing = attempt;
				return yield* attempt.pipe(
					Effect.ensuring(
						Effect.sync(() => {
							closing = undefined;
						}),
					),
				);
			}),
		);
	}

	return {
		getSqlForArgs(args) {
			return Effect.gen(function* () {
				if (closing !== undefined) {
					yield* closing;
				}
				return yield* ownership.withPermits(1)(
					Effect.uninterruptible(
						Effect.gen(function* () {
							const ws = yield* Effect.fromResult(resolveWorkspace(config, args));
							let sql = pools.get(ws.wsid);
							if (sql === undefined) {
								// Hold ownership and defer interruption until the new handle is cached.
								sql = yield* Effect.fromResult(getSql(ws.database.postgresUrl));
								pools.set(ws.wsid, sql);
							}
							return sql;
						}),
					),
				);
			});
		},
		endAll,
	};
}

/** Acquire a workspace provider and close its pools when the enclosing scope ends. */
export function acquireSqlProvider(config: Config): Effect.Effect<SqlProvider, never, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.sync(() => createSqlProvider(config)),
		(provider) => Effect.orDie(provider.endAll()),
	);
}
