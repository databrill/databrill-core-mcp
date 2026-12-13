/**
 * loadRank — types. Generalized from the original `queries/bsr.ts` (US-only,
 * single `amazon_sales_rank__us`) to any marketplace by selecting the
 * per-marketplace `amazon_sales_rank__{cc}` table(s) in scope. Those tables hold
 * one row per run of an unchanged rank of an ASIN and category.
 */

/** From the stored `categoryType`: 1 a browse-node subcategory, 0 a top-level department. */
export type RankCategoryKind = "subcategory" | "department";

/**
 * One ASIN, category and marketplace-local day: the rank of the run of unchanged ranks that covers the day. There is
 * no row for a day after a run was last seen until the next fetch.
 */

export interface RankPoint {
	country: string;
	asin: string;
	date: string; // YYYY-MM-DD, the marketplace's local calendar day
	firstSeenAt: string; // ISO 8601 UTC, the first fetch time of the run; can fall before `date`
	lastSeenAt: string; // ISO 8601 UTC, the last fetch time of the run; can fall after `date`
	rank: number;
	category: string; // raw code (numeric id or label)
	categoryKind: RankCategoryKind;
	categoryName: string;
}

export interface LoadRankParams {
	stores: string;
	when: string;
	products?: string | undefined;
}

export interface LoadRankResult {
	meta: {
		dateFirst: string;
		dateLast: string;
		stores: string[]; // marketplaces that actually have a rank table
		missingRankTables: string[]; // requested countries with no amazon_sales_rank__{cc}
		rowCount: number;
	};
	data: RankPoint[];
}
