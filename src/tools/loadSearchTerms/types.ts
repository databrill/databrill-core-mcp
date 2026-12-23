import { Schema } from "effect";

export const DEFAULT_SEARCH_TERM_ROW_LIMIT = 100;
export const MAX_SEARCH_TERM_ROW_LIMIT = 1000;
export const MAX_SEARCH_TERM_OFFSET = 10000;
export const MAX_SEARCH_TERM_DAYS = 90;

/** The groupBy values, in the order meta.groupBy reports them. */
export const SEARCH_TERM_GROUP_BY = [
	"campaign",
	"adGroup",
	"target",
	"adProduct",
	"asin",
	"parentAsin",
	"family",
] as const;
export type SearchTermGroupBy = (typeof SEARCH_TERM_GROUP_BY)[number];

export const SearchTermParamsSchema = Schema.Struct({
	stores: Schema.NonEmptyString,
	when: Schema.NonEmptyString,
	groupBy: Schema.NonEmptyString,
	products: Schema.optional(Schema.NonEmptyString),
	clicksMin: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	campaignId: Schema.optional(Schema.NonEmptyString),
	adGroupId: Schema.optional(Schema.NonEmptyString),
	searchTerm: Schema.optional(Schema.NonEmptyString),
	adProduct: Schema.optional(Schema.NonEmptyString),
	rowLimit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_SEARCH_TERM_ROW_LIMIT }))),
	offset: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_SEARCH_TERM_OFFSET }))),
	// The frontend validates the workspace selection and injects its connection.
	wsid: Schema.optional(Schema.String),
});

export type LoadSearchTermsParams = typeof SearchTermParamsSchema.Type;

interface SearchTermStore {
	readonly merchantId: string;
	readonly marketplaceId: string;
	readonly dateDataLatest: string | null;
}

/** The optional fields are present exactly when groupBy names the value that adds them. */
interface SearchTermRow {
	readonly merchantId: string;
	readonly marketplaceId: string;
	readonly currency: string | null;
	readonly searchTerm: string;
	/** Added by campaign. */
	readonly campaignId?: string;
	/** Added by adGroup. */
	readonly adGroupId?: string;
	/** Added by target, with targetMatchType. */
	readonly target?: string;
	readonly targetMatchType?: string;
	/** Added by adProduct. */
	readonly adProduct?: string;
	/** Added by asin. */
	readonly asin?: string;
	/** Added by parentAsin; null when the marketplace's catalog gives the ASIN no parent. */
	readonly parentAsin?: string | null;
	/** Added by family; null when the ASIN has no configured family. */
	readonly family?: string | null;
	readonly impressions: number;
	readonly clicks: number;
	readonly spend: number;
	readonly purchases: number;
	readonly units: number;
	readonly sales: number;
}

export interface LoadSearchTermsResult {
	readonly meta: {
		readonly dateFirst: string | null;
		readonly dateLast: string | null;
		readonly dateDataLatest: string | null;
		readonly stores: readonly SearchTermStore[];
		readonly groupBy: readonly SearchTermGroupBy[];
		readonly rowLimit: number;
		readonly offset: number;
		readonly returnedRows: number;
		readonly hasMore: boolean;
		readonly nextOffset: number | null;
		readonly narrowingRequired: boolean;
		readonly coverage: string;
	};
	readonly data: readonly SearchTermRow[];
}
