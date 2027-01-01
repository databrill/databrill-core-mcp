/**
 * Units sold per ASIN over the days velocity is averaged on, from the canonical Sales & Traffic and orders readers.
 * Those readers own which day of a source is usable and which orders count.
 */
import {
	type AmazonOrdersResult,
	type AmazonReportSalesAndTrafficResult,
	type CanonicalQueryRunner,
	type createCanonicalQueryBuilder,
	loadAmazonOrders,
	loadAmazonReportSalesAndTraffic,
} from "@jsr/databrill__core-pg-kysely/canonical";
import { Effect } from "effect";
import { calcCompleteSum, calcSalesWindow } from "../../inventoryRunway.ts";
import type { ResolvedStore } from "../../resolveStores.ts";
import { addDaysToIsoDate } from "../loadAmazonFbaStockouts/loadStockoutsFromFbaLedger.ts";
import type { ReadOptional } from "./readOptional.ts";
import { ORDERS_TABLES, REPORT_TABLES } from "./sourceTables.ts";
import type { InventoryDateRange } from "./types.ts";

export interface StoreSales {
	readonly dateFirst: string;
	readonly dateLast: string;
	readonly salesReportDates: InventoryDateRange | null;
	readonly ordersDates: InventoryDateRange | null;
	/** Units per ASIN with rows in the window; null when neither source covers it. */
	readonly unitsByAsin: ReadonlyMap<string, number | null> | null;
}

/** Load one store's units. Without a covered window, the dates are the `days` completed days nothing covers. */
export function loadStoreSales(input: {
	readonly sql: CanonicalQueryRunner;
	readonly db: ReturnType<typeof createCanonicalQueryBuilder>;
	readonly readOptional: ReadOptional;
	readonly store: ResolvedStore;
	readonly days: number;
	readonly dateLastCompleted: string;
}): Effect.Effect<StoreSales, Error> {
	return Effect.gen(function* () {
		const { sql, db, readOptional, store, days, dateLastCompleted } = input;
		const request = { level: "ASIN", timeGranularity: "DAY", stores: [store] } as const;
		// The window ends on one of the last `days` completed days, so this is the first day it can start on.
		const dateReadFirst = addDaysToIsoDate(dateLastCompleted, 2 - 2 * days);

		const report = yield* readOptional(
			REPORT_TABLES,
			loadAmazonReportSalesAndTraffic(db, sql, {
				...request,
				window: { kind: "explicit", dateFirst: dateReadFirst, dateLast: dateLastCompleted },
				measures: ["unitsOrdered"],
			}),
		);
		const reportDateLast = calcUsableDateLast(report);
		const ordersReadFirst =
			reportDateLast === null || reportDateLast < dateReadFirst
				? dateReadFirst
				: addDaysToIsoDate(reportDateLast, 1);
		const orders =
			ordersReadFirst > dateLastCompleted
				? null
				: yield* readOptional(
						ORDERS_TABLES,
						loadAmazonOrders(db, sql, {
							...request,
							window: { kind: "explicit", dateFirst: ordersReadFirst, dateLast: dateLastCompleted },
							measures: ["units"],
						}),
					);

		const window = calcSalesWindow({
			days,
			dateLastCompleted,
			reportDateLast,
			ordersDateLast: calcUsableDateLast(orders),
		});
		if (window === null) {
			return {
				dateFirst: addDaysToIsoDate(dateLastCompleted, 1 - days),
				dateLast: dateLastCompleted,
				salesReportDates: null,
				ordersDates: null,
				unitsByAsin: null,
			};
		}
		const { dateFirst, dateLast } = window;
		const salesReportDates = window.reportDateLast === null ? null : { dateFirst, dateLast: window.reportDateLast };
		const ordersDates = window.ordersDateFirst === null ? null : { dateFirst: window.ordersDateFirst, dateLast };

		const unitsPerDay = new Map<string, (number | null)[]>();
		for (const [result, measure, dates] of [
			[report, "unitsOrdered", salesReportDates],
			[orders, "units", ordersDates],
		] as const) {
			for (const row of result?.rows ?? []) {
				const asin = row.key["asin"];
				if (
					// mwc-keep conditionalExpression: ruled 2026-12-23, the row type of the canonical readers, which other code shares, allows a missing key
					asin === undefined ||
					dates === null ||
					row.period < dates.dateFirst ||
					row.period > dates.dateLast
				) {
					continue;
				}
				const units = unitsPerDay.get(asin) ?? [];
				// mwc-keep conditionalExpression: ruled 2026-12-23, the row type of the canonical readers, which other code shares, allows a missing measure
				units.push(row.measures[measure] ?? null);
				unitsPerDay.set(asin, units);
			}
		}
		return {
			dateFirst,
			dateLast,
			salesReportDates,
			ordersDates,
			unitsByAsin: new Map([...unitsPerDay].map(([asin, units]) => [asin, calcCompleteSum(units)])),
		};
	});
}

/** The last usable day of the one store a canonical result was asked for. */
function calcUsableDateLast(result: AmazonReportSalesAndTrafficResult | AmazonOrdersResult | null): string | null {
	// mwc-keep conditionalExpression: ruled 2026-12-23, the result type of the canonical readers, which other code shares, allows a null freshness
	return result?.freshness?.perStore[0]?.maxDefinitiveDate ?? null;
}
