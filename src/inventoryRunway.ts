/**
 * Sales velocity and stock runway of Amazon inventory: the window units are counted over, and what they say about
 * how long stock lasts. Unknown inputs are null and stay null in what is computed from them; zero is an observation.
 */

import { DateTime } from "effect";

/** The days units are counted over, each read from exactly one source. */
export interface SalesWindow {
	readonly dateFirst: string;
	readonly dateLast: string;
	/** Days `dateFirst`..`reportDateLast` are read from the Sales & Traffic report; null when none are. */
	readonly reportDateLast: string | null;
	/** Days `ordersDateFirst`..`dateLast` are read from the orders report; null when none are. */
	readonly ordersDateFirst: string | null;
}

/**
 * The `days` calendar days ending on the last completed day that either source covers.
 *
 * Sales & Traffic is read up to its last usable day and orders from the day after it, so no day is counted twice.
 *
 * @param input.days - Length of the window, a positive whole number.
 * @param input.dateLastCompleted - Yesterday in the store's time zone, `YYYY-MM-DD`.
 * @param input.reportDateLast - The last usable day of the store's Sales & Traffic report, or null.
 * @param input.ordersDateLast - The last completed day with orders in the store's orders report, or null.
 * @returns The window, or null when neither source reaches the `days` days ending on `dateLastCompleted`.
 */
export function calcSalesWindow(input: {
	readonly days: number;
	readonly dateLastCompleted: string;
	readonly reportDateLast: string | null;
	readonly ordersDateLast: string | null;
}): SalesWindow | null {
	const { days, dateLastCompleted } = input;
	const covered = [input.reportDateLast, input.ordersDateLast].filter((date) => date !== null).sort();
	const newest = covered.at(-1);
	if (newest === undefined || newest <= addDays(dateLastCompleted, -days)) {
		return null;
	}
	const dateLast = newest < dateLastCompleted ? newest : dateLastCompleted;
	const dateFirst = addDays(dateLast, 1 - days);
	if (input.reportDateLast === null || input.reportDateLast < dateFirst) {
		return { dateFirst, dateLast, reportDateLast: null, ordersDateFirst: dateFirst };
	}
	if (input.reportDateLast >= dateLast) {
		return { dateFirst, dateLast, reportDateLast: dateLast, ordersDateFirst: null };
	}
	return {
		dateFirst,
		dateLast,
		reportDateLast: input.reportDateLast,
		ordersDateFirst: addDays(input.reportDateLast, 1),
	};
}

/** What the units of a window say about how long stock lasts. Runway is unrounded. */
export interface StockRunway {
	readonly velocityPerDay: number | null;
	readonly runwayDays: number | null;
	readonly runwayWithInboundDays: number | null;
	readonly noRecentSales: boolean | null;
}

/**
 * Velocity over a window and the days of stock at that velocity.
 *
 * @param input.unitsSold - Units sold in the window, or null when sales are unknown.
 * @param input.days - Length of the window, whatever number of them had sales.
 * @param input.available - Units that can be sold now, or null when unknown.
 * @param input.inbound - Units on their way, or null when unknown.
 * @returns A runway is null when its stock is unknown, and when velocity is unknown or zero.
 */
export function calcStockRunway(input: {
	readonly unitsSold: number | null;
	readonly days: number;
	readonly available: number | null;
	readonly inbound: number | null;
}): StockRunway {
	const { unitsSold, available } = input;
	if (unitsSold === null) {
		return { velocityPerDay: null, runwayDays: null, runwayWithInboundDays: null, noRecentSales: null };
	}
	const velocityPerDay = unitsSold / input.days;
	const daysOf = (stock: number | null) => (stock === null || velocityPerDay <= 0 ? null : stock / velocityPerDay);
	return {
		velocityPerDay,
		runwayDays: daysOf(available),
		runwayWithInboundDays: daysOf(calcCompleteSum([available, input.inbound])),
		noRecentSales: unitsSold <= 0,
	};
}

/** The sum of `values`, or null when there are none or any of them is unknown. */
export function calcCompleteSum(values: readonly (number | null)[]): number | null {
	let sum = 0;
	for (const value of values) {
		if (value === null) {
			return null;
		}
		sum += value;
	}
	return values.length === 0 ? null : sum;
}

function addDays(date: string, days: number): string {
	return DateTime.formatIsoDateUtc(DateTime.add(DateTime.makeUnsafe(date), { days }));
}
