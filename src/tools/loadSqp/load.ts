/**
 * loadSqp — Search Query Performance: our-vs-market impressions/clicks/cart adds/
 * purchases per period, plus the top search queries by market impressions. Generalized
 * from the original `querySqpWeekly` / `querySqpKeywords` (which were US-only).
 *
 * Reads `amzreport_SEARCH_QUERY_PERFORMANCE`, which is pre-aggregated by the
 * report's own timeUnit (WEEK or MONTH) — so `timeUnit` selects rows, it is not
 * a re-bucketing.
 *
 * Grain rule, and the one thing to get right here: a row is one (search query,
 * ASIN, marketplace, period). The `asin*` counts are ours and add up across
 * rows; the `total*` counts are whole-market figures that the report repeats
 * identically on every ASIN row of a (searchQuery, marketplaceId, dateFirst)
 * group, and must NEVER be summed across ASINs. Both queries below therefore
 * aggregate in two levels: a CTE at the market grain (`MAX` on the `total*`
 * columns, `SUM` on the `asin*` ones), then an outer roll-up that sums both
 * across search queries, periods and marketplaces as the output grain requires.
 * Summing the `total*` columns directly multiplies the market denominator by the
 * number of our ASINs ranking for each term, so every share derived from these counts
 * comes out smaller than the truth by that same factor.
 *
 * The `products` filter stays inside the CTE, so a term the filtered ASIN set
 * does not appear on drops out of the denominator too: the market total means
 * "market impressions for the terms this product set appears on", which is the
 * right denominator for a scoped share. Do not move it outside.
 *
 * Rows with an empty `searchQuery` are excluded inside the CTE, so both
 * statements leave them out. Amazon's report leaves the term empty on some
 * rows, and the empty term stands for a different search in each period and
 * marketplace: its market figures are not one search's, and summing it across
 * periods would produce a keyword row made of unrelated searches that also
 * takes a top-N slot.
 *
 * The keyword statement counts its own groups with a window function, which
 * Postgres evaluates after GROUP BY and before LIMIT. `totalKeywordCount` is
 * therefore the number of search queries the same statement matched, under the
 * same filters.
 *
 * Verifying the repeated-constant assumption on a workspace that looks off:
 *   SELECT count(*) FROM (
 *     SELECT 1 FROM "amzreport_SEARCH_QUERY_PERFORMANCE"
 *     WHERE "timeUnit" = 'WEEK' AND "dateFirst" = '<week>'
 *     GROUP BY "searchQuery", "marketplaceId", "dateFirst"
 *     HAVING count(DISTINCT "totalQueryImpressionCount") > 1
 *   ) t;
 * Zero is the expected answer. A non-zero count means two report vintages are in
 * the table — fix the data, do not switch to `AVG`, which would hide it.
 */
import { sql as ksql } from "kysely";
import { type ProductSelection, productSelectionPredicate, resolveProductsForStores } from "../../productSelection.ts";
import { Effect, Result } from "effect";
import type postgres from "postgres";
import { createCanonicalQueryBuilder } from "@jsr/databrill__core-pg-kysely/canonical";
import { marketplaceIdToMarketplaceInfo } from "../../amazonConstants.ts";
import { isoDateParam, runCompiled } from "../../runCompiled.ts";
import { makeLoaderQueryRunner } from "../../runLoaderStatement.ts";
import { resolveStores } from "../../resolveStores.ts";
import { resolveWhen } from "../loadAds/loadAds.ts";
import {
	DEFAULT_KEYWORD_LIMIT,
	type LoadSqpParams,
	type LoadSqpResult,
	MAX_KEYWORD_LIMIT,
	type SqpCounts,
	type SqpKeywordRow,
	type SqpPeriodRow,
	VALID_SQP_TIME_UNITS,
} from "./types.ts";

function fail(msg: string): Result.Result<never, Error> {
	return Result.fail(new Error(msg));
}

/** Our count over the market's, as a fraction rounded to 4 significant figures; null when the market count is 0. */
function share(ours: number, market: number): number | null {
	return market > 0 ? Number((ours / market).toPrecision(4)) : null;
}

/** The summed counts both output queries select, under the same aliases. */
interface SqpCountColumns {
	readonly ourImpressions: string;
	readonly marketImpressions: string;
	readonly ourClicks: string;
	readonly marketClicks: string;
	readonly ourCartAdds: string;
	readonly marketCartAdds: string;
	readonly ourPurchases: string;
	readonly marketPurchases: string;
}

function sqpCounts(r: SqpCountColumns): SqpCounts {
	const ourImpressions = Number(r.ourImpressions);
	const marketImpressions = Number(r.marketImpressions);
	const ourClicks = Number(r.ourClicks);
	const marketClicks = Number(r.marketClicks);
	const ourCartAdds = Number(r.ourCartAdds);
	const marketCartAdds = Number(r.marketCartAdds);
	const ourPurchases = Number(r.ourPurchases);
	const marketPurchases = Number(r.marketPurchases);
	return {
		ourImpressions,
		marketImpressions,
		impressionShare: share(ourImpressions, marketImpressions),
		ourClicks,
		marketClicks,
		clickShare: share(ourClicks, marketClicks),
		ourCartAdds,
		marketCartAdds,
		cartAddShare: share(ourCartAdds, marketCartAdds),
		ourPurchases,
		marketPurchases,
		purchaseShare: share(ourPurchases, marketPurchases),
	};
}

/** Validate keywordLimit: a whole number from 1 to MAX_KEYWORD_LIMIT; above the maximum is rejected, not clamped. */
export function parseKeywordLimit(value: number | undefined): Result.Result<number, Error> {
	return Result.gen(function* () {
		if (value === undefined) {
			return DEFAULT_KEYWORD_LIMIT;
		}
		if (!Number.isInteger(value) || value < 1) {
			return yield* fail(`keywordLimit must be a whole number from 1 to ${MAX_KEYWORD_LIMIT}`);
		}
		if (value > MAX_KEYWORD_LIMIT) {
			return yield* fail(
				`keywordLimit ${value} exceeds the maximum of ${MAX_KEYWORD_LIMIT}; request ${MAX_KEYWORD_LIMIT} or fewer`,
			);
		}
		return value;
	});
}

/** Tell the caller that the keyword list is the top of a longer one, and how to see more of it. */
function keywordNotice(totalKeywordCount: number, keywordLimit: number): string {
	const raiseAdvice = keywordLimit < MAX_KEYWORD_LIMIT ? `raise keywordLimit (maximum ${MAX_KEYWORD_LIMIT}) or ` : "";
	return (
		`Returned ${keywordLimit} of ${totalKeywordCount} matching search queries, ordered by market impressions: ` +
		`the effective keywordLimit is ${keywordLimit}. To see others, ${raiseAdvice}` +
		"select fewer products, stores or dates."
	);
}

export function loadSqp(params: LoadSqpParams, pool: postgres.Sql): Effect.Effect<LoadSqpResult, Error> {
	return Effect.gen(function* () {
		const sql = yield* makeLoaderQueryRunner(pool);
		if (!params.stores) {
			return yield* Effect.fromResult(fail("stores is required"));
		}
		if (!params.when) {
			return yield* Effect.fromResult(fail("when is required"));
		}

		const requestedTimeUnit = params.timeUnit ? params.timeUnit.toUpperCase() : "WEEK";
		const timeUnit = VALID_SQP_TIME_UNITS.find((value) => value === requestedTimeUnit);
		if (timeUnit === undefined) {
			return yield* Effect.fromResult(
				fail(`Unknown timeUnit '${params.timeUnit}'. Valid: ${VALID_SQP_TIME_UNITS.join(", ")}`),
			);
		}
		const keywordLimit = yield* Effect.fromResult(parseKeywordLimit(params.keywordLimit));

		const stores = yield* resolveStores(params.stores, sql);
		const range = yield* resolveWhen(params.when, sql);

		let asins: ProductSelection | null = null;
		if (params.products) {
			asins = yield* resolveProductsForStores(params.products, sql, stores);
			if (asins.size === 0) {
				return yield* Effect.fromResult(fail("products resolved to zero ASINs"));
			}
		}
		const db = createCanonicalQueryBuilder();

		let perQuery = db
			.selectFrom("amzreport_SEARCH_QUERY_PERFORMANCE")
			.select((eb) => [
				"marketplaceId",
				"dateFirst",
				"searchQuery",
				eb.fn.sum<string>(eb.ref("asinImpressionCount")).as("ourImpressions"),
				eb.fn.sum<string>(eb.ref("asinClickCount")).as("ourClicks"),
				eb.fn.sum<string>(eb.ref("asinCartAddCount")).as("ourCartAdds"),
				eb.fn.sum<string>(eb.ref("asinPurchaseCount")).as("ourPurchases"),
				// MAX, not SUM: the total* columns are whole-market figures that the
				// report repeats identically on every ASIN row of a (searchQuery,
				// marketplaceId, dateFirst) group. MAX reads that single value; SUM
				// would multiply it by the number of our ASINs that happen to rank for
				// the term.
				eb.fn.max<number>(eb.ref("totalQueryImpressionCount")).as("marketImpressions"),
				eb.fn.max<number>(eb.ref("totalClickCount")).as("marketClicks"),
				eb.fn.max<number>(eb.ref("totalCartAddCount")).as("marketCartAdds"),
				eb.fn.max<number>(eb.ref("totalPurchaseCount")).as("marketPurchases"),
			])
			.where("timeUnit", "=", timeUnit)
			// Keep exact pairs: separate IN lists would include unrequested stores
			// when different merchants are selected in different marketplaces.
			.where((eb) =>
				eb(
					eb.refTuple("merchantId", "marketplaceId"),
					"in",
					stores.map((s) => eb.tuple(s.merchantId, s.marketplaceId)),
				),
			)
			.where("dateFirst", ">=", isoDateParam(range.dateFirst))
			.where("dateFirst", "<=", isoDateParam(range.dateLast))
			// The empty search term is excluded here, so both statements leave it out — see the module doc.
			.where("searchQuery", "<>", "")
			.groupBy(["marketplaceId", "dateFirst", "searchQuery"]);
		// The products filter stays INSIDE the CTE — see the module doc.
		if (asins !== null) {
			perQuery = perQuery.where(productSelectionPredicate(asins, ksql.ref("asin"), ksql.ref("marketplaceId")));
		}

		const periodRows = yield* runCompiled(sql, () =>
			db
				.with("per_query", () => perQuery)
				.selectFrom("per_query")
				.select((eb) => [
					"marketplaceId",
					eb.cast<string>(eb.ref("dateFirst"), "text").as("period"),
					eb.fn.sum<string>("ourImpressions").as("ourImpressions"),
					eb.fn.sum<string>("marketImpressions").as("marketImpressions"),
					eb.fn.sum<string>("ourClicks").as("ourClicks"),
					eb.fn.sum<string>("marketClicks").as("marketClicks"),
					eb.fn.sum<string>("ourCartAdds").as("ourCartAdds"),
					eb.fn.sum<string>("marketCartAdds").as("marketCartAdds"),
					eb.fn.sum<string>("ourPurchases").as("ourPurchases"),
					eb.fn.sum<string>("marketPurchases").as("marketPurchases"),
				])
				.groupBy(["marketplaceId", "dateFirst"])
				.orderBy("dateFirst")
				.orderBy("marketplaceId")
				.compile(),
		);

		const periods: SqpPeriodRow[] = periodRows.map((r) => ({
			country: marketplaceIdToMarketplaceInfo[r.marketplaceId]!.countryCode,
			marketplaceId: r.marketplaceId,
			period: r.period,
			...sqpCounts(r),
		}));

		const keywordRows = yield* runCompiled(sql, () =>
			db
				.with("per_query", () => perQuery)
				.selectFrom("per_query")
				.select((eb) => [
					eb.ref("searchQuery").as("q"),
					eb.fn.countAll<string>().over().as("totalKeywordCount"),
					eb.fn.sum<string>("ourImpressions").as("ourImpressions"),
					eb.fn.sum<string>("marketImpressions").as("marketImpressions"),
					eb.fn.sum<string>("ourClicks").as("ourClicks"),
					eb.fn.sum<string>("marketClicks").as("marketClicks"),
					eb.fn.sum<string>("ourCartAdds").as("ourCartAdds"),
					eb.fn.sum<string>("marketCartAdds").as("marketCartAdds"),
					eb.fn.sum<string>("ourPurchases").as("ourPurchases"),
					eb.fn.sum<string>("marketPurchases").as("marketPurchases"),
				])
				.groupBy("searchQuery")
				.orderBy("marketImpressions", (ob) => ob.desc())
				.orderBy("searchQuery")
				.limit(keywordLimit)
				.compile(),
		);

		const keywords: SqpKeywordRow[] = keywordRows.map((r) => ({ q: r.q, ...sqpCounts(r) }));
		// Every row repeats the same total. No row means that no search query matched.
		const totalKeywordCount = Number(keywordRows[0]?.totalKeywordCount ?? 0);
		const isTruncated = totalKeywordCount > keywords.length;

		return {
			meta: {
				dateFirst: range.dateFirst,
				dateLast: range.dateLast,
				stores: [...new Set(stores.map((s) => s.countryCode))],
				timeUnit,
				periodCount: periods.length,
				keywordCount: keywords.length,
				limit: keywordLimit,
				totalKeywordCount,
				isTruncated,
				truncatedBy: isTruncated ? "rows" : null,
				notice: isTruncated ? keywordNotice(totalKeywordCount, keywordLimit) : null,
			},
			periods,
			keywords,
		};
	});
}
