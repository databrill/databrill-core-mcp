import { UNRESOLVED_ASIN } from "../loadAds/loadAds.ts";
import { loadSearchTerms } from "./load.ts";
import {
	DEFAULT_SEARCH_TERM_ROW_LIMIT,
	MAX_SEARCH_TERM_DAYS,
	MAX_SEARCH_TERM_OFFSET,
	MAX_SEARCH_TERM_ROW_LIMIT,
	SEARCH_TERM_GROUP_BY,
} from "./types.ts";

export const loadSearchTermsTool = {
	name: "loadSearchTerms",
	description:
		"Fetch the search terms customers used, as reported by Amazon Ads, for keyword harvesting and negative-keyword " +
		"analysis. Filter with products (family, parent ASIN or child ASIN) and choose the level of detail separately with " +
		"groupBy. Each row has the reported term (which may be a product identifier), merchant, marketplace and source " +
		"currency, the fields groupBy names, and impressions, clicks, spend, purchases, units and sales summed over the " +
		"window; there is no time series. Includes terms with zero purchases. Impressions are incomplete, so do not compute " +
		"CTR. Each Sponsored Brands figure counts once; one reported without an ASIN is assigned to the first ASIN of its " +
		`ad's creative. Rows without a known ASIN have asin ${UNRESOLVED_ASIN}. Recent conversions may change and ` +
		"historical duplicates can affect totals. Rows are ordered by spend descending; when meta.hasMore is true, use " +
		"meta.nextOffset with the same explicit dates, groupBy and filters, or narrow the request if meta.narrowingRequired " +
		"is true. A page's totals cover its rows only.",
	inputSchema: {
		type: "object",
		properties: {
			stores: {
				type: "string",
				minLength: 1,
				description:
					"Comma-separated country, region (na, eu, fe), marketplaceId, '*', or {merchantId}-{scope} for active real stores.",
			},
			when: {
				type: "string",
				minLength: 1,
				description:
					`ISO 8601 interval or duration (for example P7D), up to ${MAX_SEARCH_TERM_DAYS} inclusive dates. A duration ends on the latest ad date of the selected stores.`,
			},
			groupBy: {
				type: "string",
				minLength: 1,
				description:
					`Comma-separated, from ${SEARCH_TERM_GROUP_BY.join(", ")}. Required. Every row already has ` +
					"the search term, merchant, marketplace and currency; each value adds its fields and splits the totals " +
					"by them. 'target' adds target and targetMatchType.",
			},
			products: {
				type: "string",
				minLength: 1,
				description:
					"Optional comma-separated filter: family names, parent ASINs (expanded within each marketplace), or child " +
					"ASINs. It selects rows and does not split them: add asin, parentAsin or family to groupBy for that. A " +
					"name that maps to no ASIN is dropped; the call fails when none resolves.",
			},
			clicksMin: {
				type: "integer",
				minimum: 0,
				description:
					"Optional. Keep only rows with at least this many clicks, summed over the whole window for the row's group.",
			},
			campaignId: { type: "string", minLength: 1, description: "Optional exact campaign ID." },
			adGroupId: { type: "string", minLength: 1, description: "Optional exact ad group ID." },
			searchTerm: {
				type: "string",
				minLength: 1,
				description: "Optional exact reported term, preserving spacing and case.",
			},
			adProduct: {
				type: "string",
				minLength: 1,
				description: "Optional exact source ad-product label, for example 'Sponsored Brands'.",
			},
			rowLimit: {
				type: "integer",
				minimum: 1,
				maximum: MAX_SEARCH_TERM_ROW_LIMIT,
				default: DEFAULT_SEARCH_TERM_ROW_LIMIT,
			},
			offset: { type: "integer", minimum: 0, maximum: MAX_SEARCH_TERM_OFFSET, default: 0 },
		},
		required: ["stores", "when", "groupBy"],
		additionalProperties: false,
	},
	run: loadSearchTerms,
};
