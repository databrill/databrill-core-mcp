/**
 * loadTraffic — per-ASIN (or family) Sales & Traffic metrics over a window.
 *
 * Store inputs use the shared store resolver; product inputs retain their
 * marketplace when expanding parent ASINs. Metric queries are compiled by the canonical
 * `AmazonReport_SALES_AND_TRAFFIC` reader, once per marketplace so its ASIN and
 * FAMILY levels do not merge marketplace rows that this public result retains.
 */
import { type ProductSelection, resolveProductsForStores } from "../../productSelection.ts";
import {
	type AmazonReportSalesAndTrafficResult,
	type AmazonReportSalesAndTrafficRow,
	type CanonicalLevel,
	type CanonicalWindow,
	createCanonicalQueryBuilder,
	loadAmazonReportSalesAndTraffic,
	MISSING_FAMILY,
} from "@jsr/databrill__core-pg-kysely/canonical";
import { Array, Effect, Order, Result } from "effect";
import type postgres from "postgres";
import type { DateInterval } from "../../DateInterval.ts";
import { calcWhenDateInterval, parseWhenIntervalOrDuration } from "../../resolveWhenDateInterval.ts";
import { makeLoaderQueryRunner } from "../../runLoaderStatement.ts";
import { type ResolvedStore, resolveStores } from "../../resolveStores.ts";
import {
	type LoadTrafficParams,
	type LoadTrafficResult,
	type TrafficGroupBy,
	type TrafficRow,
	type TrafficTimeUnit,
	VALID_TRAFFIC_GROUP_BY,
	VALID_TRAFFIC_TIME_UNITS,
} from "./types.ts";

/** The only canonical measures exposed through loadTraffic's established result. */
const LOAD_TRAFFIC_CANONICAL_MEASURES = [
	"sessions",
	"unitsOrdered",
	"orderedProductSales",
	"unitSessionPercentage",
] as const;

interface MarketplaceGroup {
	readonly marketplaceId: string;
	readonly countryCode: string;
	readonly stores: { readonly merchantId: string; readonly marketplaceId: string }[];
	readonly merchantIds: Set<string>;
}

function fail(msg: string): Result.Result<never, Error> {
	return Result.fail(new Error(msg));
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

function isTrafficGroupBy(value: string): value is TrafficGroupBy {
	return VALID_TRAFFIC_GROUP_BY.some((candidate) => candidate === value);
}

function isTrafficTimeUnit(value: string): value is TrafficTimeUnit {
	return VALID_TRAFFIC_TIME_UNITS.some((candidate) => candidate === value);
}

function parseTrafficGroupBy(value: string): Result.Result<TrafficGroupBy, Error> {
	return Result.gen(function* () {
		if (isTrafficGroupBy(value)) {
			return value;
		}
		return yield* fail(`Unknown groupBy '${value}'. Valid: ${VALID_TRAFFIC_GROUP_BY.join(", ")}`);
	});
}

function parseTrafficTimeUnit(value: string): Result.Result<TrafficTimeUnit, Error> {
	return Result.gen(function* () {
		if (isTrafficTimeUnit(value)) {
			return value;
		}
		return yield* fail(`Unknown timeUnit '${value}'. Valid: ${VALID_TRAFFIC_TIME_UNITS.join(", ")}`);
	});
}

function groupStoresByMarketplace(
	stores: Array.NonEmptyReadonlyArray<ResolvedStore>,
): Array.NonEmptyReadonlyArray<MarketplaceGroup> {
	function initGroup(store: ResolvedStore): MarketplaceGroup {
		return {
			marketplaceId: store.marketplaceId,
			countryCode: store.countryCode,
			stores: [],
			merchantIds: new Set<string>(),
		};
	}

	const first = initGroup(stores[0]);
	const orderedGroups: Array.NonEmptyArray<MarketplaceGroup> = [first];
	const groups = new Map<string, MarketplaceGroup>([[first.marketplaceId, first]]);
	for (const store of stores) {
		let group = groups.get(store.marketplaceId);
		if (group === undefined) {
			group = initGroup(store);
			groups.set(store.marketplaceId, group);
			orderedGroups.push(group);
		}
		if (!group.merchantIds.has(store.merchantId)) {
			group.merchantIds.add(store.merchantId);
			group.stores.push({ merchantId: store.merchantId, marketplaceId: store.marketplaceId });
		}
	}
	return orderedGroups;
}

function resultError(result: AmazonReportSalesAndTrafficResult): string {
	const reasons = result.unavailable.map((entry) => entry.reason);
	return reasons.length === 0 ? "No definitive Sales and Traffic date was found" : reasons.join(" ");
}

function numberMeasure(row: AmazonReportSalesAndTrafficRow, name: string): number {
	return row.measures[name] ?? 0;
}

function mapTrafficRow(
	row: AmazonReportSalesAndTrafficRow,
	group: MarketplaceGroup,
	groupBy: TrafficGroupBy,
): TrafficRow {
	const sessions = numberMeasure(row, "sessions");
	const units = numberMeasure(row, "unitsOrdered");
	const out: TrafficRow = {
		country: group.countryCode,
		marketplaceId: group.marketplaceId,
		period: row.period,
		sessions: round2(sessions),
		units: round2(units),
		sales: round2(numberMeasure(row, "orderedProductSales")),
		cr: round2(numberMeasure(row, "unitSessionPercentage")),
	};
	if (groupBy === "family") {
		out.family = row.key["family"] ?? MISSING_FAMILY;
	} else {
		out.asin = row.key["asin"] ?? "";
	}
	return out;
}

function compareTrafficRows(left: TrafficRow, right: TrafficRow, groupBy: TrafficGroupBy): number {
	const period = left.period.localeCompare(right.period);
	if (period !== 0) {
		return period;
	}
	const leftGroup = groupBy === "family" ? (left.family ?? "") : (left.asin ?? "");
	const rightGroup = groupBy === "family" ? (right.family ?? "") : (right.asin ?? "");
	const grouped = leftGroup.localeCompare(rightGroup);
	return grouped !== 0 ? grouped : left.marketplaceId.localeCompare(right.marketplaceId);
}

/**
 * Loads Sales and Traffic sessions, units, sales and conversion rate per product and period.
 *
 * @param params - The tool's input. A `when` that is a duration alone ends on the latest day every selected
 * marketplace has data for.
 * @param pool - The tenant connection.
 * @returns The rows with their store and product context, or an error for input the tool does not accept, stores or
 * products that resolve to nothing, and a failed read.
 */
export function loadTraffic(params: LoadTrafficParams, pool: postgres.Sql): Effect.Effect<LoadTrafficResult, Error> {
	return Effect.gen(function* () {
		const sql = yield* makeLoaderQueryRunner(pool);
		if (!params.stores) {
			return yield* Effect.fromResult(fail("stores is required"));
		}
		if (!params.when) {
			return yield* Effect.fromResult(fail("when is required"));
		}

		const groupBy = yield* Effect.fromResult(parseTrafficGroupBy(params.groupBy ?? "asin"));
		const timeUnit = yield* Effect.fromResult(
			parseTrafficTimeUnit(params.timeUnit ? params.timeUnit.toUpperCase() : "WEEK"),
		);

		const stores = yield* resolveStores(params.stores, sql);
		const marketplaceGroups = groupStoresByMarketplace(stores);
		const when = yield* Effect.fromResult(parseWhenIntervalOrDuration(params.when));

		let productAsins: ProductSelection | null = null;
		if (params.products) {
			productAsins = yield* resolveProductsForStores(params.products, sql, stores);
			if (productAsins.size === 0) {
				return yield* Effect.fromResult(fail("products resolved to zero ASINs"));
			}
		}

		const db = createCanonicalQueryBuilder();
		const level: CanonicalLevel = groupBy === "family" ? "FAMILY" : "ASIN";
		function loadGroup(
			group: MarketplaceGroup,
			window: CanonicalWindow,
			measures: readonly string[],
		): Effect.Effect<
			{ readonly group: MarketplaceGroup; readonly result: AmazonReportSalesAndTrafficResult },
			Error
		> {
			return loadAmazonReportSalesAndTraffic(db, sql, {
				level,
				timeGranularity: timeUnit,
				window,
				stores: group.stores,
				asins: productAsins === null ? undefined : [...(productAsins.get(group.marketplaceId) ?? [])],
				measures,
			}).pipe(Effect.map((result) => ({ group, result })));
		}

		let range: DateInterval;
		if (when.kind === "explicit") {
			range = when.interval;
		} else {
			const probes = yield* Effect.forEach(
				marketplaceGroups,
				(group) => loadGroup(group, { kind: "trailingDays", days: 1 }, ["sessions"]),
				{ concurrency: "unbounded" },
			);
			const dates = yield* Effect.forEach(probes, ({ group, result }) => {
				if (result.window === null) {
					return Effect.fail(new Error(`${group.countryCode}: ${resultError(result)}`));
				}
				return Effect.succeed(result.window.dateLast);
			});
			const dateLast = Array.min(dates, Order.String);
			range = yield* Effect.fromResult(calcWhenDateInterval(when.duration, { dateLast }));
		}

		const canonicalResults = yield* Effect.forEach(
			marketplaceGroups,
			(group) =>
				loadGroup(
					group,
					{ kind: "explicit", dateFirst: range.dateFirst, dateLast: range.dateLast },
					LOAD_TRAFFIC_CANONICAL_MEASURES,
				),
			{ concurrency: "unbounded" },
		);
		const data: TrafficRow[] = [];
		for (const { group, result } of canonicalResults) {
			if (when.kind === "trailing" && result.window === null) {
				return yield* Effect.fromResult(fail(`${group.countryCode}: ${resultError(result)}`));
			}
			for (const row of result.rows) {
				data.push(mapTrafficRow(row, group, groupBy));
			}
		}
		data.sort((left, right) => compareTrafficRows(left, right, groupBy));

		return {
			meta: {
				dateFirst: range.dateFirst,
				dateLast: range.dateLast,
				stores: [...new Set(stores.map((store) => store.countryCode))],
				rowCount: data.length,
				groupBy,
				timeUnit,
			},
			data,
		};
	});
}
