/**
 * Search-term totals ported from the independent advertising search-term metric reference.
 * Every row is one search term, merchant, marketplace and source currency; groupBy splits it further.
 * The product filter and groupBy are independent: products selects source rows by their resolved ASIN,
 * and a product column appears only when groupBy names it.
 */
import { type CanonicalQueryRunner, createCanonicalQueryBuilder } from "@jsr/databrill__core-pg-kysely/canonical";
import { DateTime, Duration, Effect, Result, Schema } from "effect";
import { sql as ksql } from "kysely";
import type { Sql } from "postgres";
import type { DateInterval } from "../../DateInterval.ts";
import { catalogRows } from "../../catalogRows.ts";
import { kyselySbAggregateHasPerAsinTwin_SAP, SPONSORED_BRANDS } from "../../kyselySbAggregateHasPerAsinTwin.ts";
import { type ProductSelection, productSelectionPredicate, resolveProductsForStores } from "../../productSelection.ts";
import { type ResolvedStore, resolveStores, StoreSpecError } from "../../resolveStores.ts";
import { calcWhenDateInterval, parseWhenIntervalOrDuration } from "../../resolveWhenDateInterval.ts";
import { isoDateParam, runCompiled } from "../../runCompiled.ts";
import { makeLimitedQueryRunner, withReadTransaction } from "../../sqlGuardrails.ts";
import type { McpToolHooks } from "../../toolHooks.ts";
import {
	caseOverRef,
	distinctMarketplaces,
	probeFamilyTable,
	resolvedAsinExpr,
	sbAsinLookup,
	UNRESOLVED_ASIN,
} from "../loadAds/loadAds.ts";
import {
	DEFAULT_SEARCH_TERM_ROW_LIMIT,
	type LoadSearchTermsParams,
	type LoadSearchTermsResult,
	MAX_SEARCH_TERM_DAYS,
	MAX_SEARCH_TERM_OFFSET,
	SEARCH_TERM_GROUP_BY,
	type SearchTermGroupBy,
	SearchTermParamsSchema,
} from "./types.ts";

const REPORT = "amzadapi_reports_v1__search_asin_placement__byDay";
const ROW_COLUMNS = ["merchantId", "marketplaceId", "budgetCurrency", "searchTerm"] as const;

const COLUMNS_BY_GROUP = {
	campaign: ["campaignId"],
	adGroup: ["adGroupId"],
	target: ["target", "targetMatchType"],
	adProduct: ["adProduct"],
	asin: ["asin"],
	parentAsin: ["parentAsin"],
	family: ["family"],
} as const;

const NULL_TEXT = ksql<string | null>`NULL::text`;

// The whitespace removed by ECMAScript String.trim(). Retained terms keep their original characters.
const TERM_WHITESPACE =
	" \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

const COVERAGE =
	"Named reported terms only, including terms with spend and zero purchases. Each Sponsored Brands " +
	"report key counts once: its per-ASIN rows when it has any, else its aggregate row, assigned to the first ASIN of " +
	`its ad's creative. Rows without a known ASIN have asin ${UNRESOLVED_ASIN} and match no products filter. ` +
	"Impressions are incomplete and formats without reported terms are absent. Purchases, units and sales are source " +
	"totals including the report's attribution components. Recent conversions may change and historical ingestion " +
	"duplicates may affect totals. Blank and unknown ad-product labels remain separate when groupBy has adProduct. " +
	"Use the same explicit dates, groupBy and filters for later pages; report revisions may shift offsets. Any total " +
	"from a page covers that page only.";

function parseGroupBy(text: string): Result.Result<readonly SearchTermGroupBy[], Error> {
	const requested = text.split(",").map((value) => value.trim());
	const unknown = requested.find((value) => !SEARCH_TERM_GROUP_BY.some((dimension) => dimension === value));
	if (unknown !== undefined) {
		return Result.fail(new Error(`Unknown groupBy value '${unknown}'. Valid: ${SEARCH_TERM_GROUP_BY.join(", ")}`));
	}
	return Result.succeed(SEARCH_TERM_GROUP_BY.filter((dimension) => requested.includes(dimension)));
}

function validateRange(range: DateInterval): Result.Result<DateInterval, RangeError> {
	const days =
		Duration.toDays(DateTime.distance(DateTime.makeUnsafe(range.dateFirst), DateTime.makeUnsafe(range.dateLast))) +
		1;
	if (days > MAX_SEARCH_TERM_DAYS) {
		return Result.fail(new RangeError(`when must cover at most ${MAX_SEARCH_TERM_DAYS} inclusive dates`));
	}
	return Result.succeed(range);
}

function loadStoreFreshness(tx: CanonicalQueryRunner, stores: readonly ResolvedStore[]) {
	const db = createCanonicalQueryBuilder();
	return Effect.forEach(stores, (store) =>
		Effect.gen(function* () {
			// The report's primary key begins with merchant, marketplace and date. One backward
			// index lookup per pair finds freshness without aggregating its whole history.
			const rows = yield* runCompiled(tx, () =>
				db
					.selectFrom(REPORT)
					.select((eb) => eb.cast<string>("date", "text").as("dateDataLatest"))
					.where("merchantId", "=", store.merchantId)
					.where("marketplaceId", "=", store.marketplaceId)
					.orderBy("date", "desc")
					.limit(1)
					.compile(),
			);
			return {
				merchantId: store.merchantId,
				marketplaceId: store.marketplaceId,
				dateDataLatest: rows[0]?.dateDataLatest ?? null,
			};
		}),
	);
}

function loadPage(
	tx: CanonicalQueryRunner,
	options: {
		readonly stores: readonly ResolvedStore[];
		readonly range: DateInterval;
		readonly params: LoadSearchTermsParams;
		readonly groupBy: readonly SearchTermGroupBy[];
		readonly products: ProductSelection | null;
		readonly rowLimit: number;
		readonly offset: number;
	},
) {
	return Effect.gen(function* () {
		const { stores, range, params, groupBy, products, rowLimit, offset } = options;
		const db = createCanonicalQueryBuilder();
		const familyTable = groupBy.includes("family") && (yield* probeFamilyTable(db, tx));
		const country = yield* Effect.fromResult(
			caseOverRef(
				"r.marketplaceId",
				distinctMarketplaces(stores),
				(store) => store.marketplaceId,
				(store) => store.countryCode,
			),
		);
		const resolvedAsin = resolvedAsinExpr();
		// One line per counted source row. Every join is on a unique key, so none multiplies or drops rows
		// and every groupBy sums the same ones. An ad ID is unique only within its merchant and marketplace.
		let counted = sbAsinLookup(db, stores)
			.selectFrom(`${REPORT} as r`)
			.leftJoin("sb_asin_lookup as sb_lookup", (join) =>
				join
					.onRef("r.adId", "=", "sb_lookup.adId")
					.onRef("r.merchantId", "=", "sb_lookup.merchantId")
					.onRef("r.marketplaceId", "=", "sb_lookup.marketplaceId"),
			)
			.$if(familyTable, (qb) =>
				qb.leftJoin("brand_config_amazon_asin as fam", (join) => join.on("fam.asin", "=", resolvedAsin)),
			)
			.$if(groupBy.includes("parentAsin"), (qb) =>
				qb.leftJoin(catalogRows().as("cat"), (join) =>
					join.on("cat.asin", "=", resolvedAsin).on("cat.country", "=", country),
				),
			)
			.select([
				"r.merchantId",
				"r.marketplaceId",
				"r.budgetCurrency",
				"r.searchTerm",
				"r.campaignId",
				"r.adGroupId",
				"r.target",
				"r.targetMatchType",
				"r.adProduct",
				resolvedAsin.as("asin"),
				(groupBy.includes("parentAsin") ? ksql.ref<string | null>("cat.parent_asin") : NULL_TEXT).as(
					"parentAsin",
				),
				(familyTable ? ksql.ref<string | null>("fam.family") : NULL_TEXT).as("family"),
				"r.impressions",
				"r.clicks",
				"r.totalCost",
				"r.purchases",
				"r.unitsSold",
				"r.sales",
			])
			.where((eb) =>
				eb(
					eb.refTuple("r.merchantId", "r.marketplaceId"),
					"in",
					stores.map((store) => eb.tuple(store.merchantId, store.marketplaceId)),
				),
			)
			.where("r.date", ">=", isoDateParam(range.dateFirst))
			.where("r.date", "<=", isoDateParam(range.dateLast))
			.where((eb) => eb(eb.fn<string>("btrim", [eb.ref("r.searchTerm"), eb.val(TERM_WHITESPACE)]), "!=", ""))
			// Each Sponsored Brands key once; see kyselySbAggregateHasPerAsinTwin.ts.
			.where((eb) =>
				eb.not(
					eb.and([
						eb("r.adProduct", "=", SPONSORED_BRANDS),
						eb("r.advertisedProductId", "=", ""),
						eb.exists(kyselySbAggregateHasPerAsinTwin_SAP(db, "r")),
					]),
				),
			);
		for (const field of ["campaignId", "adGroupId", "searchTerm", "adProduct"] as const) {
			const value = params[field];
			if (value !== undefined) {
				counted = counted.where(`r.${field}`, "=", value);
			}
		}
		if (products !== null) {
			counted = counted.where(productSelectionPredicate(products, resolvedAsin, ksql.ref("r.marketplaceId")));
		}

		const groupColumns = [...ROW_COLUMNS, ...groupBy.flatMap((dimension) => COLUMNS_BY_GROUP[dimension])];
		// Money is summed as numeric: a double precision sum depends on the order of its additions, so groups
		// with equal spend could differ in the last digit and change places between pages.
		let query = db
			.selectFrom(counted.as("counted"))
			.select(groupColumns)
			.select((eb) => [
				eb.cast<number>(eb.fn.sum("impressions"), "double precision").as("impressions"),
				eb.cast<number>(eb.fn.sum("clicks"), "double precision").as("clicks"),
				eb.cast<number>(eb.fn.sum(eb.cast<string>("totalCost", "numeric")), "double precision").as("spend"),
				eb.cast<number>(eb.fn.sum("purchases"), "double precision").as("purchases"),
				eb.cast<number>(eb.fn.sum("unitsSold"), "double precision").as("units"),
				eb.cast<number>(eb.fn.sum(eb.cast<string>("sales", "numeric")), "double precision").as("sales"),
			])
			.groupBy(groupColumns)
			.orderBy("spend", "desc");
		if (params.clicksMin !== undefined) {
			const clicksMin = params.clicksMin;
			// Tests the group's sum over the window, before the page is taken.
			query = query.having((eb) => eb(eb.fn.sum("clicks"), ">=", clicksMin));
		}
		for (const column of groupColumns) {
			query = query.orderBy(ksql`${ksql.ref(column)} COLLATE "C" ASC`);
		}
		return yield* runCompiled(tx, () =>
			query
				.limit(rowLimit + 1)
				.offset(offset)
				.compile(),
		);
	});
}

/** Load one bounded page of reported search terms from the selected workspace's ad data. */
export function loadSearchTerms(
	args: LoadSearchTermsParams | Record<string, unknown>,
	sql: Sql,
	hooks?: McpToolHooks,
): Effect.Effect<LoadSearchTermsResult, Error> {
	return Effect.gen(function* () {
		const params = yield* Schema.decodeUnknownEffect(SearchTermParamsSchema, { onExcessProperty: "error" })(args);
		const groupBy = yield* Effect.fromResult(parseGroupBy(params.groupBy));
		const rowLimit = params.rowLimit ?? DEFAULT_SEARCH_TERM_ROW_LIMIT;
		const offset = params.offset ?? 0;
		const when = yield* Effect.fromResult(parseWhenIntervalOrDuration(params.when));
		const explicitRange = when.kind === "explicit" ? yield* Effect.fromResult(validateRange(when.interval)) : null;

		const loaded = yield* withReadTransaction(sql, hooks, (runStatement) =>
			Effect.gen(function* () {
				const tx = yield* makeLimitedQueryRunner(runStatement);
				const stores = yield* resolveStores(params.stores, tx);
				const freshness = yield* loadStoreFreshness(tx, stores);
				let dateDataLatest: string | null = null;
				for (const store of freshness) {
					if (
						store.dateDataLatest !== null &&
						(dateDataLatest === null || store.dateDataLatest > dateDataLatest)
					) {
						dateDataLatest = store.dateDataLatest;
					}
				}

				let range = explicitRange;
				if (when.kind === "trailing" && dateDataLatest !== null) {
					const trailing = Result.flatMap(
						calcWhenDateInterval(when.duration, { dateLast: dateDataLatest }),
						validateRange,
					);
					if (Result.isFailure(trailing)) {
						// The SQL transaction redacts driver failures. A range error is caller input,
						// so carry it as a result value and report it after the read-only transaction.
						return Result.fail(trailing.failure);
					}
					range = trailing.success;
				}
				const products =
					params.products === undefined ? null : yield* resolveProductsForStores(params.products, tx, stores);
				if (products?.size === 0) {
					return Result.fail(new Error("products resolved to zero ASINs"));
				}
				const rows =
					range === null
						? []
						: yield* loadPage(tx, { stores, range, params, groupBy, products, rowLimit, offset });
				const data = rows.slice(0, rowLimit).map(({ budgetCurrency, ...row }) => ({
					...row,
					currency: budgetCurrency === "" ? null : budgetCurrency,
				}));
				const hasMore = rows.length > rowLimit;
				const next = offset + data.length;
				const nextOffset = hasMore && next <= MAX_SEARCH_TERM_OFFSET ? next : null;
				const result: LoadSearchTermsResult = {
					meta: {
						dateFirst: range?.dateFirst ?? null,
						dateLast: range?.dateLast ?? null,
						dateDataLatest,
						stores: freshness,
						groupBy,
						rowLimit,
						offset,
						returnedRows: data.length,
						hasMore,
						nextOffset,
						narrowingRequired: hasMore && nextOffset === null,
						coverage: COVERAGE,
					},
					data,
				};
				return Result.succeed(result);
			}),
		).pipe(Effect.mapError((error) => (error.cause instanceof StoreSpecError ? error.cause : error)));
		return yield* Effect.fromResult(loaded);
	});
}
