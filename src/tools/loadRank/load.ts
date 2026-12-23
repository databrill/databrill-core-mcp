/**
 * loadRank — BSR (Best Sellers Rank) trend per ASIN over a window. Generalized
 * from the original single-client `queryBsrTrend`: the rank table is per-marketplace
 * (`amazon_sales_rank__{cc}`), so we pick the table(s) for the resolved
 * countries and resolve numeric subcategory codes to names via
 * `amazon_browse_node` keyed on that country's marketplace_code.
 *
 * The rank table holds one row per run of an unchanged rank of an ASIN and
 * category: `time` is the first fetch that returned the rank, `lastSeenAt` the
 * last. One row per (asin, category, day) is returned: the rank of the run with
 * the greatest `time` before the day's end whose `lastSeenAt` is on or after the
 * day's start, so every day weighs the same and every rank returned is one Amazon
 * reported. A day after a run's `lastSeenAt` gets no row from that run. The row
 * carries the run's two ends as `firstSeenAt` and `lastSeenAt`; either can fall
 * outside the day. The day is the marketplace's local calendar day, from its time
 * zone in `amazonConstants.ts`, and the `when` window selects those days.
 *
 * `categoryType` says what a category is: 1 a browse-node subcategory, named from
 * `amazon_browse_node` where that table exists, 0 a top-level department, which
 * that table does not name, so its key is its `categoryName`.
 */
import { type ProductSelection, resolveProductsForStores } from "../../productSelection.ts";
import { Effect, Result } from "effect";
import { tryPromiseOrOperationError } from "../../effectErrors.ts";
import postgres from "postgres";
import { createCanonicalQueryBuilder } from "@jsr/databrill__core-pg-kysely/canonical";
import { marketplaceIdToMarketplaceInfo } from "../../amazonConstants.ts";
import { runCompiled } from "../../runCompiled.ts";
import { resolveStores } from "../../resolveStores.ts";
import { resolveWhen } from "../loadAds/loadAds.ts";
import type { LoadRankParams, LoadRankResult, RankCategoryKind, RankPoint } from "./types.ts";

function fail(msg: string): Result.Result<never, Error> {
	return Result.fail(new Error(msg));
}

/** `categoryType` 0 is a top-level department, 1 a browse-node subcategory. */
function categoryKindOf(categoryType: 0 | 1): RankCategoryKind {
	return categoryType === 0 ? "department" : "subcategory";
}

/**
 * A subcategory whose key is all digits is a browse-node id, which `amazon_browse_node` (`id` is `int8`) can name.
 * A subcategory with any other key, as in the demo data, is shown by its key.
 */
function isBrowseNodeId(categoryKind: RankCategoryKind, category: string): boolean {
	return categoryKind === "subcategory" && /^\d+$/.test(category);
}

export function loadRank(params: LoadRankParams, sql: postgres.Sql): Effect.Effect<LoadRankResult, Error> {
	return Effect.gen(function* () {
		if (!params.stores) return yield* Effect.fromResult(fail("stores is required"));
		if (!params.when) return yield* Effect.fromResult(fail("when is required"));

		const stores = yield* resolveStores(params.stores, sql);
		const countries = [...new Set(stores.map((s) => s.countryCode))]; // uppercase, e.g. DE
		// Every store of a country is in that country's marketplace.
		const marketplaceIdByCountry = new Map(stores.map((s) => [s.countryCode, s.marketplaceId]));
		const range = yield* resolveWhen(params.when, sql);

		let asins: ProductSelection | null = null;
		if (params.products) {
			asins = yield* resolveProductsForStores(params.products, sql, stores);
			if (asins.size === 0) return yield* Effect.fromResult(fail("products resolved to zero ASINs"));
		}

		// Which per-marketplace rank tables actually exist?
		// These direct driver calls cannot be cancelled; finish each before releasing the connection.
		const wanted = countries.map((c) => `amazon_sales_rank__${c.toLowerCase()}`);
		const existRows = yield* tryPromiseOrOperationError(
			() =>
				sql<Array<{ table_name: string }>>`
		SELECT table_name FROM information_schema.tables
		WHERE table_schema = ANY(current_schemas(false)) AND table_name IN ${sql(wanted)}
	`,
		).pipe(Effect.uninterruptible);
		const existing = new Set(existRows.map((r) => r.table_name));

		// Subcategory names come from amazon_browse_node, which not every client DB
		// has — resolve names only when it's present, else fall back to the code.
		const browseRows = yield* tryPromiseOrOperationError(
			() =>
				sql<Array<{ exists: boolean }>>`
		SELECT EXISTS (
			SELECT 1 FROM information_schema.tables
			WHERE table_schema = ANY(current_schemas(false)) AND table_name = 'amazon_browse_node'
		) AS exists
	`,
		).pipe(Effect.uninterruptible);
		const hasBrowseNode = browseRows[0]?.exists === true;

		// One builder for the whole invocation: it is where a future
		// `.withSchema(workspaceSchema)` would attach.
		const db = createCanonicalQueryBuilder();

		const data: RankPoint[] = [];
		const present: string[] = [];
		const missing: string[] = [];

		for (const country of countries) {
			const table = `amazon_sales_rank__${country.toLowerCase()}`;
			if (!existing.has(table)) {
				missing.push(country);
				continue;
			}
			const marketplaceId = marketplaceIdByCountry.get(country) ?? country;
			const tz = marketplaceIdToMarketplaceInfo[marketplaceId]?.timeZone;
			if (tz === undefined) {
				return yield* Effect.fromResult(fail(`No time zone is known for marketplace ${marketplaceId}`));
			}
			present.push(country);

			// Runs that overlap the window: started before local midnight after the last day,
			// last seen on or after local midnight of the first day, as UTC instants. The
			// predicates stay on the raw "time" and "lastSeenAt" columns so the index and
			// partition pruning on "time" apply. Each run then yields one row per local day
			// it covers inside the window, from the local date of its "time" to the local
			// date of its "lastSeenAt"; where runs of one category cover the same day, the
			// one with the greatest "time" wins. The days are computed in the subquery, so
			// DISTINCT ON and ORDER BY name a column rather than repeating an expression with
			// its own time-zone parameter, which would not match.
			const selectedAsins = asins?.get(marketplaceId);
			const asinFilter = asins === null ? sql`` : sql`AND asin = ANY(${[...(selectedAsins ?? [])]}::text[])`;
			const rows = yield* tryPromiseOrOperationError(
				() =>
					sql<
						Array<{
							asin: string;
							categoryId: string;
							categoryType: 0 | 1;
							rank: number;
							date: string;
							firstSeenAt: string;
							lastSeenAt: string;
						}>
					>`
			SELECT DISTINCT ON (asin, "categoryId", day)
				asin, "categoryId", "categoryType", rank, day::text AS date,
				to_char("time" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "firstSeenAt",
				to_char("lastSeenAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "lastSeenAt"
			FROM (
				SELECT r.asin, r."categoryId", r."categoryType", r.rank, r."time", r."lastSeenAt", d.day::date AS day
				FROM ${sql(table)} r
				CROSS JOIN LATERAL generate_series(
					greatest((r."time" AT TIME ZONE ${tz})::date, ${range.dateFirst}::date)::timestamp,
					least((r."lastSeenAt" AT TIME ZONE ${tz})::date, ${range.dateLast}::date)::timestamp,
					interval '1 day'
				) AS d(day)
				WHERE r."time" < (${range.dateLast}::date + 1)::timestamp AT TIME ZONE ${tz}
					AND r."lastSeenAt" >= (${range.dateFirst}::date)::timestamp AT TIME ZONE ${tz}
					${asinFilter}
			) s
			ORDER BY asin, "categoryId", day, "time" DESC
		`,
			).pipe(Effect.uninterruptible);

			// Resolve browse-node subcategory codes → display names for this marketplace.
			const numeric = [
				...new Set(
					rows
						.filter((r) => isBrowseNodeId(categoryKindOf(r.categoryType), r.categoryId))
						.map((r) => r.categoryId),
				),
			];
			const nameMap = new Map<string, string>();
			if (hasBrowseNode && numeric.length > 0) {
				// The digit STRINGS are bound, not `Number(...)`: `amazon_browse_node.id`
				// is `int8`, whose select type is `string`, so a `number[]` operand does
				// not type-check. Nothing changes on the wire — postgres.js infers OID 0
				// (unspecified) for both a number and a string, and Postgres resolves it
				// against the `int8` column either way.
				const nameRows = yield* runCompiled(sql, () =>
					db
						.selectFrom("amazon_browse_node")
						.select((eb) => [eb.cast<string>(eb.ref("id"), "text").as("id"), "name"])
						.where("marketplace_code", "=", country)
						.where("id", "in", numeric)
						.compile(),
				);
				for (const nr of nameRows) nameMap.set(nr.id, nr.name);
			}

			for (const r of rows) {
				const category = r.categoryId;
				const categoryKind = categoryKindOf(r.categoryType);
				data.push({
					country,
					asin: r.asin,
					date: r.date,
					firstSeenAt: r.firstSeenAt,
					lastSeenAt: r.lastSeenAt,
					rank: Number(r.rank),
					category,
					categoryKind,
					categoryName: isBrowseNodeId(categoryKind, category)
						? (nameMap.get(category) ?? `subcategory ${category}`)
						: category,
				});
			}
		}

		return {
			meta: {
				dateFirst: range.dateFirst,
				dateLast: range.dateLast,
				stores: present,
				missingRankTables: missing,
				rowCount: data.length,
			},
			data,
		};
	});
}
