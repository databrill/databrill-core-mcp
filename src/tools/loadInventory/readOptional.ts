import { Effect } from "effect";
import type { Array } from "effect";
import type { SourceTable } from "./sourceTables.ts";

/** Run `read` over `tables`, or give null when one of them is absent. Every failure of `read` stays a failure. */
export type ReadOptional = <A>(
	tables: Array.NonEmptyReadonlyArray<SourceTable>,
	read: Effect.Effect<A, Error>,
) => Effect.Effect<A | null, Error>;

/** A `ReadOptional` over the tables known to be absent. */
export function makeReadOptional(missingTables: ReadonlySet<SourceTable>): ReadOptional {
	return (tables, read) => (tables.some((table) => missingTables.has(table)) ? Effect.succeed(null) : read);
}
