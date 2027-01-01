/**
 * Binds the `params` of `executeSql` and `writeSql` to the placeholders of the
 * caller's statement. Both tools use this one implementation.
 *
 * `params` must NEVER go to `tx.unsafe` as they are, although the driver accepts them
 * and most values arrive correctly. postgres.js takes the type of each placeholder
 * from Postgres and serialises the value by that type, which stores wrong data
 * without an error: the text `{"a":1}` becomes a JSON string in a `jsonb` column rather
 * than an object.
 *
 * So every value but null is sent as text of type `unknown`, which Postgres reads exactly
 * as it reads a quoted literal: the type's own input function decides what the text
 * means, and refuses what it cannot read.
 *
 * A list or an object has no such text until the placeholder's type is known. A list is
 * `{"a","b"}` to an array type and `["a","b"]` to a JSON type, and guessing also stores
 * wrong data without an error: as an array literal, an empty list becomes the object
 * `{}` in `jsonb`, and any list becomes the text `{"a","b"}` in a `text` column.
 * Postgres is therefore asked for the types first, and a type that is neither is
 * refused. That costs four more round trips, for a call with a list or an object only.
 */

import { Array as Arr, Effect, Result, Schema } from "effect";
import type { Parameter, Sql } from "postgres";
import { authoredError } from "./authoredError.ts";
import type { LimitedStatementRunner } from "./sqlGuardrails.ts";

/** One caller statement and the values for its placeholders. */
export interface SqlInput {
	readonly statement: string;
	readonly params: readonly Schema.Json[];
}

type SqlScalar = string | number | boolean | null;

/** What Postgres reports for one placeholder. */
interface SqlParamType {
	readonly name: string;
	readonly isJson: boolean;
	readonly isArray: boolean;
	/** What separates the elements in an array literal: `;` for `box[]`, `,` for every other built-in type. */
	readonly delimiter: string;
}

export const SqlParamsSchema = Schema.Array(Schema.Json);

/** The part of a SQL tool's arguments that holds its values. */
export const SqlParamsArgs = Schema.Struct({ params: Schema.optionalKey(SqlParamsSchema) });

/** The `params` property in the input schema of both SQL tools. */
export const SQL_PARAMS_PROPERTY = {
	type: "array",
	// Any JSON value.
	items: {},
	description:
		"Values for the placeholders $1, $2, … in sql: one entry per placeholder, in order. Send each value as " +
		"it is, without quotes or escaping of your own. Text, numbers, true and false are read as Postgres reads " +
		"a quoted literal, so cast a placeholder whose type the statement leaves open ($1::date). null is SQL " +
		"NULL. A list goes to an array parameter (= ANY($1)) or a JSON parameter, an object to a JSON parameter; " +
		"any other type is refused. A list of objects holds many rows in one parameter: FROM jsonb_to_recordset($1) AS " +
		"r(name text, amount numeric). Send a whole number of more than 15 digits as text, because a JSON number " +
		"that long can lose digits.",
} as const;

/** The OID of `unknown`, the type Postgres gives a quoted literal before it reads the literal as its target type. */
const UNKNOWN_TYPE_OID = 705;

/**
 * Turn the caller's values into the arguments of `tx.unsafe(statement, …)`.
 *
 * Postgres refuses a wrong number of values itself when the statement runs.
 *
 * @param sql - Used only to mark each value with its type; nothing runs on it
 * @param runStatement - Runs the two questions about the types in the transaction the statement will run in
 * @param input - The statement, which is described but never run here, and its values
 * @returns One argument per value. Fails when Postgres cannot describe the statement, or
 *   when a list or an object stands for a placeholder of a type that cannot take it
 */
export function bindSqlParams(
	sql: Sql,
	runStatement: LimitedStatementRunner,
	input: SqlInput,
): Effect.Effect<(Parameter<string> | null)[], Error> {
	return Effect.gen(function* () {
		const { params } = input;
		const texts = params.every(isScalar)
			? params.map(scalarText)
			: yield* Effect.fromResult(
					Result.all(
						// `zip` stops at the shorter list. With too few values Postgres refuses the statement itself.
						Arr.zip(params, yield* loadSqlParamTypes(runStatement, input)).map(([param, type], index) =>
							paramText(param, type, index + 1),
						),
					),
				);
		return texts.map((text) => (text === null ? null : sql.typed(text, UNKNOWN_TYPE_OID)));
	});
}

/** Ask Postgres for the type of each placeholder. Describing a statement does not run it. */
function loadSqlParamTypes(
	runStatement: LimitedStatementRunner,
	input: SqlInput,
): Effect.Effect<readonly SqlParamType[], Error> {
	return Effect.gen(function* () {
		// Describing a statement needs no values, so every placeholder gets null.
		const { types } = yield* runStatement((tx) =>
			tx
				.unsafe(
					input.statement,
					input.params.map(() => null),
				)
				.describe(),
		);
		return yield* runStatement(
			(tx) => tx<SqlParamType[]>`
				SELECT format_type("type"."oid", NULL) AS "name",
					"type"."oid" IN ('json'::regtype, 'jsonb'::regtype) AS "isJson",
					"type"."typcategory" = 'A' AS "isArray",
					"type"."typdelim" AS "delimiter"
				FROM unnest(${toArrayLiteral(types, ",")}::text::oid[]) WITH ORDINALITY AS "param" ("oid", "position")
				JOIN "pg_catalog"."pg_type" AS "type" ON "type"."oid" = "param"."oid"
				ORDER BY "param"."position"
			`,
		);
	});
}

export function paramText(
	param: Schema.Json,
	type: SqlParamType,
	position: number,
): Result.Result<string | null, Error> {
	if (isScalar(param)) {
		return Result.succeed(scalarText(param));
	}
	if (type.isJson) {
		return Result.succeed(JSON.stringify(param));
	}
	if (!Array.isArray(param)) {
		return Result.fail(authoredError(`$${position} is an object, but Postgres expects ${type.name}`));
	}
	if (!type.isArray) {
		return Result.fail(authoredError(`$${position} is a list, but Postgres expects ${type.name}`));
	}
	if (!param.every(isScalar)) {
		return Result.fail(
			authoredError(`$${position} is a list with a list or an object in it, but Postgres expects ${type.name}`),
		);
	}
	return Result.succeed(toArrayLiteral(param, type.delimiter));
}

/** A Postgres array literal. Quoting every element keeps the text `NULL` and empty text apart from null. */
function toArrayLiteral(list: readonly SqlScalar[], delimiter: string): string {
	const elements = list.map((element) =>
		element === null ? "NULL" : `"${String(element).replace(/["\\]/g, "\\$&")}"`,
	);
	return `{${elements.join(delimiter)}}`;
}

function scalarText(value: SqlScalar): string | null {
	return value === null ? null : String(value);
}

function isScalar(value: Schema.Json): value is SqlScalar {
	return value === null || typeof value !== "object";
}
