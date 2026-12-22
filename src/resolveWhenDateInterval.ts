import { DateTime, Result } from "effect";
import type { DateInterval } from "./DateInterval.ts";
import {
	parseWhenAst,
	type WhenAst,
	type WhenAst_Date,
	type WhenAst_DateTime,
	type WhenAst_Duration,
} from "./parseWhenAst.ts";

type WhenIntervalOrDuration =
	| { readonly kind: "explicit"; readonly interval: DateInterval }
	| { readonly kind: "trailing"; readonly duration: WhenDuration };

/** A non-negative duration with every component present, as `DateTime.add` and `DateTime.subtract` take it. */
export interface WhenDuration {
	readonly years: number;
	readonly months: number;
	readonly weeks: number;
	readonly days: number;
	readonly hours: number;
	readonly minutes: number;
	readonly seconds: number;
}

/** `parse` carries the grammar's `WhenAstError` as its `cause`. */
type WhenParseError = Error & { readonly kind: "parse" | "unsupported" | "negative" };

const ISO_DATE_LENGTH = "YYYY-MM-DD".length;
const MAX_YEAR = 9999;

/**
 * Resolves a `when` to a day interval that ends no later than a given day.
 *
 * @param params.when - Any text `parseWhenIntervalOrDuration` accepts.
 * @param params.dateLast - The last day the interval may contain, as `YYYY-MM-DD`. A duration alone ends on it.
 * @returns The interval. Fails as `parseWhenIntervalOrDuration` does, and with a `RangeError` when the interval ends
 * after `dateLast`.
 */
export function resolveWhenDateInterval(
	params: { readonly when: string; readonly dateLast: string },
): Result.Result<DateInterval, WhenParseError | RangeError> {
	return Result.gen(function* () {
		const parsed = yield* parseWhenIntervalOrDuration(params.when);
		if (parsed.kind === "trailing") {
			return yield* calcWhenDateInterval(parsed.duration, { dateLast: params.dateLast });
		}
		if (parsed.interval.dateLast > params.dateLast) {
			return yield* Result.fail(
				new RangeError(
					`when ends on ${parsed.interval.dateLast}, after the last allowed day, ${params.dateLast}`,
				),
			);
		}
		return parsed.interval;
	});
}

/**
 * Parses an inclusive day interval, or a duration whose end date the caller supplies.
 *
 * @param text - Two dates or date-times, a date and a duration in either order, or a duration alone. A date-time
 * counts as its written calendar day.
 * @returns `explicit` with the interval, or `trailing` with a duration for `calcWhenDateInterval`. Fails with a
 * `WhenParseError` for text of any other form, and with a `RangeError` when a date is not on the calendar, the interval
 * is reversed or the duration gives no usable interval.
 */
export function parseWhenIntervalOrDuration(
	text: string,
): Result.Result<WhenIntervalOrDuration, WhenParseError | RangeError> {
	return Result.gen(function* () {
		const ast = yield* parseAst(text);
		switch (ast._tag) {
			case "Interval_DateDate":
			case "Interval_DateTimeDatetime": {
				const dateFirst = getWrittenDay(ast.left);
				const dateLast = getWrittenDay(ast.right);
				yield* parseCalendarDay(dateFirst);
				yield* parseCalendarDay(dateLast);
				if (dateFirst > dateLast) {
					return yield* Result.fail(new RangeError(`when is reversed: ${dateFirst} is after ${dateLast}`));
				}
				return { kind: "explicit", interval: { dateFirst, dateLast } };
			}
			case "Interval_DateDuration": {
				const duration = yield* normalizeDuration(ast.right);
				const interval = yield* calcWhenDateInterval(duration, { dateFirst: getWrittenDay(ast.left) });
				return { kind: "explicit", interval };
			}
			case "Interval_DurationDate": {
				const duration = yield* normalizeDuration(ast.left);
				const interval = yield* calcWhenDateInterval(duration, { dateLast: getWrittenDay(ast.right) });
				return { kind: "explicit", interval };
			}
			case "Duration":
				return { kind: "trailing", duration: yield* normalizeDuration(ast) };
			case "Date":
			case "DateTime":
			case "Time":
				return yield* Result.fail(makeUnsupportedFormatError(ast));
		}
	});
}

/**
 * Parses a non-negative duration.
 *
 * @param text - An ISO 8601 duration such as `P30D`.
 * @returns The duration with absent components set to zero, or a `WhenParseError` whose `kind` tells malformed text,
 * a date or interval, and a negative duration apart.
 */
export function parseWhenDuration(text: string): Result.Result<WhenDuration, WhenParseError> {
	return Result.gen(function* () {
		const ast = yield* parseAst(text);
		if (ast._tag !== "Duration") {
			return yield* Result.fail(makeUnsupportedFormatError(ast));
		}
		return yield* normalizeDuration(ast);
	});
}

/**
 * Calculates the day interval of a given length that starts or ends on a given day.
 *
 * @param duration - The length, from `parseWhenIntervalOrDuration` or `parseWhenDuration`.
 * @param anchor - The interval's first or last day, inclusive, as `YYYY-MM-DD`.
 * @returns The interval, or a `RangeError` when the anchor is not on the calendar or the duration gives no usable
 * interval.
 */
export function calcWhenDateInterval(
	duration: WhenDuration,
	anchor: { readonly dateFirst: string } | { readonly dateLast: string },
): Result.Result<DateInterval, RangeError> {
	return Result.gen(function* () {
		const isForward = "dateFirst" in anchor;
		const anchorDay = isForward ? anchor.dateFirst : anchor.dateLast;
		const midnight = yield* parseCalendarDay(anchorDay);
		const computed = isForward
			? DateTime.subtract(DateTime.add(midnight, duration), { days: 1 })
			: DateTime.add(DateTime.subtract(midnight, duration), { days: 1 });

		// Arithmetic that overflows does not fail: its year is NaN, and formatting it would throw.
		const year = DateTime.getPartUtc(computed, "year");
		if (Number.isNaN(year) || year < 0 || year > MAX_YEAR) {
			return yield* Result.fail(new RangeError("The duration reaches a date outside the years 0000 to 9999"));
		}

		const computedDay = DateTime.formatIsoDate(computed);
		const dateFirst = isForward ? anchorDay : computedDay;
		const dateLast = isForward ? computedDay : anchorDay;
		if (dateFirst > dateLast) {
			return yield* Result.fail(
				new RangeError(`Duration produces a reversed date range: ${dateFirst}/${dateLast}`),
			);
		}
		return { dateFirst, dateLast };
	});
}

function parseAst(text: string): Result.Result<WhenAst, WhenParseError> {
	return Result.mapError(
		parseWhenAst(text),
		(cause) => Object.assign(new Error(`Invalid when: ${cause.message}`, { cause }), { kind: "parse" as const }),
	);
}

/** The day as written, whatever the offset of a date-time. */
function getWrittenDay(node: WhenAst_Date | WhenAst_DateTime): string {
	if (node._tag === "Date") {
		return node.date;
	}
	return node.datetime.slice(0, ISO_DATE_LENGTH);
}

function normalizeDuration(ast: WhenAst_Duration): Result.Result<WhenDuration, WhenParseError> {
	if (ast.negative === true) {
		return Result.fail(
			Object.assign(new Error("Unsupported when format: negative Duration"), { kind: "negative" as const }),
		);
	}
	return Result.succeed({
		years: ast.years ?? 0,
		months: ast.months ?? 0,
		weeks: ast.weeks ?? 0,
		days: ast.days ?? 0,
		hours: ast.hours ?? 0,
		minutes: ast.minutes ?? 0,
		seconds: ast.seconds ?? 0,
	});
}

function makeUnsupportedFormatError(ast: Exclude<WhenAst, WhenAst_Duration>): WhenParseError {
	return Object.assign(new Error(`Unsupported when format: ${ast._tag}`), { kind: "unsupported" as const });
}

/** Midnight UTC of a day. `DateTime.make` reads 30 February as 2 March, so the day must also format back to itself. */
export function parseCalendarDay(day: string): Result.Result<DateTime.Utc, RangeError> {
	return DateTime.make(day).pipe(
		Result.fromOption(() => new RangeError(`Invalid date: ${day}`)),
		Result.filterOrFail(
			(midnight) => DateTime.formatIsoDate(midnight) === day,
			() => new RangeError(`Invalid date: ${day}`),
		),
	);
}
