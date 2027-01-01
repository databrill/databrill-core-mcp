/**
 * loadSqp — types. Generalized from the original `queries/sqp.ts` (US-pinned,
 * family-scoped) to multi-marketplace with an optional product filter.
 *
 * SQP is Amazon's Search Query Performance report: for each (search query, ASIN,
 * period) it gives our counts and the whole-market totals, so a share is ours / market.
 * The whole-market totals are repeated identically on every ASIN row of a
 * (search query, marketplace, period) group and must never be summed across ASINs
 * — see the grain rule in `load.ts`.
 */

import type { TruncationCap } from "../../sqlGuardrails.ts";

export const VALID_SQP_TIME_UNITS = ["WEEK", "MONTH"] as const;

/** Top-N search queries returned when keywordLimit is not given. */
export const DEFAULT_KEYWORD_LIMIT = 25;
/** The largest keywordLimit accepted; a larger request is rejected, not clamped. */
export const MAX_KEYWORD_LIMIT = 200;
export type SqpTimeUnit = (typeof VALID_SQP_TIME_UNITS)[number];

/**
 * Our and the market's impressions, clicks, cart adds and purchases, each with
 * our share of the market. Period rows and keyword rows carry the same fields.
 *
 * A share is a fraction, not a percentage (0.12 is 12%): our count divided by
 * the market count, rounded to 4 significant figures, and null when the market
 * count is 0. The counts are exact, so a caller can divide them for more
 * precision or for a market rate: market CTR is marketClicks / marketImpressions,
 * cart-add rate marketCartAdds / marketClicks, and conversion rate
 * marketPurchases / marketClicks.
 *
 * A market rate must be derived from these counts and NEVER from Amazon's
 * per-search click, cart-add or purchase rate, which the report computes against
 * the query's search volume rather than its impressions, so it does not combine
 * with impression counts into a market CTR. The table does not store it.
 * The `dbl-metrics-sqp` skill gives the same warning.
 */
export interface SqpCounts {
	readonly ourImpressions: number;
	readonly marketImpressions: number;
	readonly impressionShare: number | null;
	readonly ourClicks: number;
	readonly marketClicks: number;
	readonly clickShare: number | null;
	readonly ourCartAdds: number;
	readonly marketCartAdds: number;
	readonly cartAddShare: number | null;
	readonly ourPurchases: number;
	readonly marketPurchases: number;
	readonly purchaseShare: number | null;
}

/** Our-vs-market counts and shares for one marketplace in one SQP period. */
export interface SqpPeriodRow extends SqpCounts {
	readonly country: string;
	readonly marketplaceId: string;
	readonly period: string; // dateFirst of the SQP period (YYYY-MM-DD)
}

/** One search query's counts and shares, aggregated across the scope. */
export interface SqpKeywordRow extends SqpCounts {
	readonly q: string;
}

export interface LoadSqpParams {
	readonly stores: string;
	readonly when: string;
	readonly products?: string | undefined; // optional family/parent/child ASIN filter
	readonly timeUnit?: string | undefined; // WEEK (default) | MONTH
	readonly keywordLimit?: number | undefined; // top-N keywords by market impressions, 1 to 200 (default 25)
}

export interface LoadSqpResult {
	readonly meta: {
		readonly dateFirst: string;
		readonly dateLast: string;
		readonly stores: readonly string[];
		readonly timeUnit: SqpTimeUnit;
		readonly periodCount: number;
		/** Keywords returned. */
		readonly keywordCount: number;
		/** The effective keywordLimit. It applies to `keywords` alone; `periods` is always complete. */
		readonly limit: number;
		/** Search queries that match the stores, dates and products, before the limit. */
		readonly totalKeywordCount: number;
		/** True when the limit left keywords out. */
		readonly isTruncated: boolean;
		readonly truncatedBy: Extract<TruncationCap, "rows"> | null;
		/** What was left out and how to see it; null when every keyword was returned. */
		readonly notice: string | null;
	};
	readonly periods: readonly SqpPeriodRow[];
	readonly keywords: readonly SqpKeywordRow[];
}
