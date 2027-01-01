/**
 * Per-ASIN inventory + runway — portable port of the agency
 * `lib/reports/lowInventory/load.ts`. Identity comes from the already-resolved
 * stores (merchant × marketplace) instead of `clients/{alias}/client.json`; the
 * connection is injected. FBM, family/label, and catalog parentAsin lookups are
 * optional: absent relations/columns use a fallback; other database errors fail the Effect.
 *
 * Two deliberate departures from that reference:
 * - The FBA and FBM stock queries filter on the store's merchant as well as its
 *   marketplace, as every sales query here does, so one seller's stock is never
 *   set against another seller's sales. The reference filters the marketplace only.
 * - The FBA query counts each FNSKU once per merchant and marketplace, from its
 *   most recently updated summary. Amazon's inventory summaries are keyed by
 *   seller SKU and repeat a commingled FNSKU's quantities on every seller SKU
 *   that points at it, so summing every row would count the same units once per
 *   SKU. A summary with no FNSKU, or an empty one, is counted on its own, by
 *   seller SKU.
 *
 * An ASIN with no family is labelled `MISSING_FAMILY`, the one label the
 * canonical readers and the family ad-spend window all use, so its stock and
 * its spend meet in one family row.
 *
 * Reads: amzreport_SALES_AND_TRAFFIC__skuByDay, amzreport_ALL_ORDERS,
 * amzspapi_catalog_items_v20220401__catalogitem, amzspapi_fbaInventory_v1__InventorySummary,
 * amzreport_MERCHANT_LISTINGS_ALL, brand_config_amazon_asin/_family.
 */
import { catalogRows as catalogSelection } from "../../catalogRows.ts";
import { Effect } from "effect";
import { currentDateTime } from "../../currentDateTime.ts";
import { isMissingRelationOrColumn } from "../../effectErrors.ts";
import { DateTime } from "luxon";
import {
	type CanonicalQueryRunner,
	createCanonicalQueryBuilder,
	MISSING_FAMILY,
} from "@jsr/databrill__core-pg-kysely/canonical";
import { type ExpressionBuilder, sql as ksql, type Kysely } from "kysely";
import { marketplaceIdToMarketplaceInfo } from "../../amazonConstants.ts";
import { isoDateParam, runCompiled } from "../../runCompiled.ts";
import { jsonbInt, jsonbText } from "../../sqlJson.ts";
import type { ResolvedStore } from "../../resolveStores.ts";
import type { LowInventoryRow } from "./types.ts";

type CanonicalDb = ReturnType<typeof createCanonicalQueryBuilder> extends Kysely<infer D> ? D : never;
type FbaSummaryEb = ExpressionBuilder<CanonicalDb, "amzspapi_fbaInventory_v1__InventorySummary">;

/**
 * The FNSKU of an FBA inventory summary; null when the summary has none. An
 * empty FNSKU counts as none, as it does for amzfact_fnsku_fbaInventory_latest:
 * kept as a key, it would put every such summary of the merchant and marketplace
 * in one group, whatever its ASIN, and keep only one of them. The empty string is
 * `sql.lit`, not a bind parameter, so this expression and the ORDER BY term match.
 */
function fnSkuKey(eb: FbaSummaryEb) {
	return ksql<string | null>`NULLIF(${jsonbText(eb.ref("doc"), "fnSku")}, ${ksql.lit("")})`;
}

/**
 * The sales window, in days, that velocity is read over: a whole number from 1
 * to 28. The unit queries read 28 days back from yesterday, so a longer window
 * would divide 28 days of units by more days than they cover.
 */
export function effectiveVelocityDays(requested: number): number {
	return Math.min(28, Math.max(1, Math.trunc(requested)));
}

/** The seller SKU of an FBA inventory summary that has no FNSKU, else null. */
function noFnSkuKey(eb: FbaSummaryEb) {
	return eb.case().when(fnSkuKey(eb), "is", null).then(eb.ref("sellerSku")).end();
}

export function loadLowInventory(
	sql: CanonicalQueryRunner,
	stores: readonly ResolvedStore[],
	velocityDaysRequested: number,
): Effect.Effect<LowInventoryRow[], Error> {
	return Effect.gen(function* () {
		const velocityDays = effectiveVelocityDays(velocityDaysRequested);
		const allRows: LowInventoryRow[] = [];
		// One builder for the whole invocation: it carries no per-store state (every
		// per-store value is a bind parameter), and it is where a future
		// `.withSchema(workspaceSchema)` would attach.
		const db = createCanonicalQueryBuilder();
		const now = yield* currentDateTime;

		for (const store of stores) {
			const marketplaceId = store.marketplaceId;
			const merchantId = store.merchantId;
			const mpInfo = marketplaceIdToMarketplaceInfo[marketplaceId];
			if (!mpInfo) continue;
			const site = mpInfo.countryCode.toUpperCase();
			const tz = mpInfo.timeZone;
			const yesterday = now.setZone(tz).minus({ days: 1 }).toISODate()!;
			const day28start = DateTime.fromISO(yesterday).minus({ days: 27 }).toISODate()!;
			const day7start = DateTime.fromISO(yesterday).minus({ days: 6 }).toISODate()!;
			const velocityStart = DateTime.fromISO(yesterday)
				.minus({ days: velocityDays - 1 })
				.toISODate()!;

			const [stMaxRow] = yield* runCompiled(sql, () =>
				db
					.selectFrom("amzreport_SALES_AND_TRAFFIC__skuByDay")
					.select((eb) => eb.cast<string | null>(eb.fn.max("date"), "text").as("maxDate"))
					.where("marketplaceId", "=", marketplaceId)
					.where("merchantId", "=", merchantId)
					.compile(),
			);
			const maxSTDate: string | null = stMaxRow?.maxDate ?? null;
			const yesterdayMinus1 = DateTime.fromISO(yesterday).minus({ days: 1 }).toISODate()!;
			const stEnd = maxSTDate && maxSTDate < yesterdayMinus1 ? maxSTDate : yesterdayMinus1;
			const aoStart = DateTime.fromISO(stEnd).plus({ days: 1 }).toISODate()!;

			// Q1 — S&T units (7d / 28d / velocity window)
			type UnitsAcc = { units1d: number; units7d: number; units28d: number; unitsVelocity: number };
			const unitsByAsin = new Map<string, UnitsAcc>();
			if (stEnd >= day28start) {
				const stRows = yield* runCompiled(sql, () =>
					db
						.selectFrom("amzreport_SALES_AND_TRAFFIC__skuByDay")
						.select((eb) => [
							eb.ref("childAsin").as("asin"),
							eb
								.cast<number | null>(
									eb.fn.sum<number | null>(
										eb
											.case()
											.when("date", ">=", isoDateParam(day7start))
											.then(jsonbInt(eb.ref("sales"), "unitsOrdered"))
											.else(ksql.lit(0))
											.end(),
									),
									"integer",
								)
								.as("units7d"),
							eb
								.cast<number | null>(
									eb.fn.sum<number | null>(jsonbInt(eb.ref("sales"), "unitsOrdered")),
									"integer",
								)
								.as("units28d"),
							eb
								.cast<number | null>(
									eb.fn.sum<number | null>(
										eb
											.case()
											.when("date", ">=", isoDateParam(velocityStart))
											.then(jsonbInt(eb.ref("sales"), "unitsOrdered"))
											.else(ksql.lit(0))
											.end(),
									),
									"integer",
								)
								.as("unitsVelocity"),
						])
						.where("marketplaceId", "=", marketplaceId)
						.where("merchantId", "=", merchantId)
						.where("date", ">=", isoDateParam(day28start))
						.where("date", "<=", isoDateParam(stEnd))
						.groupBy("childAsin")
						.compile(),
				);
				for (const r of stRows) {
					unitsByAsin.set(r.asin, {
						units1d: 0,
						units7d: Number(r.units7d) || 0,
						units28d: Number(r.units28d) || 0,
						unitsVelocity: Number(r.unitsVelocity) || 0,
					});
				}
			}

			// Q2 — ALL_ORDERS units (the recent tail S&T hasn't caught up to)
			if (aoStart <= yesterday) {
				const aoRows = yield* runCompiled(sql, () =>
					db
						.selectFrom("amzreport_ALL_ORDERS")
						.select((eb) => [
							"asin",
							eb
								.cast<number | null>(
									eb.fn.sum<number | null>(
										eb
											.case()
											.when("localdate", "=", isoDateParam(yesterday))
											.then(eb.ref("quantity"))
											.else(ksql.lit(0))
											.end(),
									),
									"integer",
								)
								.as("units1d"),
							eb
								.cast<number | null>(
									eb.fn.sum<number | null>(
										eb
											.case()
											.when("localdate", ">=", isoDateParam(day7start))
											.then(eb.ref("quantity"))
											.else(ksql.lit(0))
											.end(),
									),
									"integer",
								)
								.as("units7d"),
							eb.cast<number | null>(eb.fn.sum<number | null>("quantity"), "integer").as("units28d"),
							eb
								.cast<number | null>(
									eb.fn.sum<number | null>(
										eb
											.case()
											.when("localdate", ">=", isoDateParam(velocityStart))
											.then(eb.ref("quantity"))
											.else(ksql.lit(0))
											.end(),
									),
									"integer",
								)
								.as("unitsVelocity"),
						])
						.where("marketplace_id", "=", marketplaceId)
						.where("merchant_id", "=", merchantId)
						.where("localdate", ">=", isoDateParam(aoStart))
						.where("localdate", "<=", isoDateParam(yesterday))
						.where("order_status", "!=", "Cancelled")
						.where("asin", "is not", null)
						.groupBy("asin")
						.compile(),
				);
				for (const r of aoRows) {
					// Unreachable: the WHERE excludes a null "asin". The column is nullable in
					// the schema, so the inferred row type keeps the null the predicate removed.
					if (r.asin === null) continue;
					const e = unitsByAsin.get(r.asin);
					if (e) {
						e.units1d += Number(r.units1d) || 0;
						e.units7d += Number(r.units7d) || 0;
						e.units28d += Number(r.units28d) || 0;
						e.unitsVelocity += Number(r.unitsVelocity) || 0;
					} else {
						unitsByAsin.set(r.asin, {
							units1d: Number(r.units1d) || 0,
							units7d: Number(r.units7d) || 0,
							units28d: Number(r.units28d) || 0,
							unitsVelocity: Number(r.unitsVelocity) || 0,
						});
					}
				}
			}

			for (const [asin, u] of unitsByAsin) {
				if (u.units1d === 0 && u.units7d === 0 && u.units28d === 0) unitsByAsin.delete(asin);
			}
			if (unitsByAsin.size === 0) continue;

			const topAsins = [...unitsByAsin.keys()];

			// Q3 — parentAsin (best-effort: catalog, then S&T fallback)
			const parentAsinMap = new Map<string, string | null>();
			yield* Effect.gen(function* () {
				const catalogRows = yield* runCompiled(sql, () =>
					db
						.selectFrom(catalogSelection().as("catalog"))
						.select(["asin", "parent_asin as parentAsin"])
						.where("country", "=", site)
						.where((eb) => eb("asin", "=", eb.fn.any(ksql.val(topAsins))))
						.compile(),
				);
				for (const r of catalogRows) if (r.asin) parentAsinMap.set(r.asin, r.parentAsin ?? null);
			}).pipe(Effect.catchIf(isMissingRelationOrColumn, () => Effect.void /* best-effort */));
			const missingParent = topAsins.filter((a) => !parentAsinMap.has(a));
			if (missingParent.length > 0) {
				yield* Effect.gen(function* () {
					const stParentRows = yield* runCompiled(sql, () =>
						db
							.selectFrom("amzreport_SALES_AND_TRAFFIC__skuByDay")
							.distinctOn("childAsin")
							.select(["childAsin as asin", "parentAsin"])
							.where("marketplaceId", "=", marketplaceId)
							.where("merchantId", "=", merchantId)
							.where((eb) => eb("childAsin", "=", eb.fn.any(ksql.val(missingParent))))
							// DISTINCT ON keeps the first row of each group in ORDER BY order, so
							// these two must stay in this order and "date" must stay desc.
							.orderBy("childAsin")
							.orderBy("date", "desc")
							.compile(),
					);
					for (const r of stParentRows) parentAsinMap.set(r.asin, r.parentAsin ?? null);
				}).pipe(Effect.catchIf(isMissingRelationOrColumn, () => Effect.void /* best-effort */));
			}

			// Q4 — FBA inventory (the runway driver), one summary per FNSKU, then summed per ASIN.
			const fbaMap = new Map<string, { inventoryFba: number; inbound: number }>();
			const fbaRows = yield* runCompiled(sql, () =>
				db
					.selectFrom((eb) =>
						eb
							.selectFrom("amzspapi_fbaInventory_v1__InventorySummary")
							// DISTINCT ON keeps the first row of each group in ORDER BY order: each FNSKU's
							// most recently updated summary. A summary with no FNSKU stays its own group,
							// keyed by seller SKU; COALESCE would merge it with an FNSKU equal to that
							// seller SKU, which happens when both are the ASIN. These expressions must
							// match the leading ORDER BY terms, so keep them literal.
							.distinctOn([fnSkuKey, noFnSkuKey])
							.select((eb2) => [
								jsonbText(eb2.ref("doc"), "asin").as("asin"),
								eb2.fn
									.coalesce(
										jsonbInt(eb2.ref("doc"), "inventoryDetails", "fulfillableQuantity"),
										ksql.lit(0),
									)
									.as("fulfillable"),
								eb2.fn
									.coalesce(
										jsonbInt(eb2.ref("doc"), "inventoryDetails", "inboundReceivingQuantity"),
										ksql.lit(0),
									)
									.as("receiving"),
								eb2.fn
									.coalesce(
										jsonbInt(eb2.ref("doc"), "inventoryDetails", "inboundShippedQuantity"),
										ksql.lit(0),
									)
									.as("shipped"),
							])
							.where("merchantId", "=", merchantId)
							.where("marketplaceId", "=", marketplaceId)
							.where((eb2) => eb2(jsonbText(eb2.ref("doc"), "asin"), "=", eb2.fn.any(ksql.val(topAsins))))
							.orderBy(fnSkuKey)
							.orderBy(noFnSkuKey)
							.orderBy("updatedAt", "desc")
							.orderBy("sellerSku")
							.as("s"),
					)
					.select((eb) => [
						"asin",
						eb.cast<number | null>(eb.fn.sum<number | null>("fulfillable"), "integer").as("inventoryFba"),
						eb
							.cast<number | null>(
								eb.fn.sum<number | null>(eb("receiving", "+", eb.ref("shipped"))),
								"integer",
							)
							.as("inbound"),
					])
					.groupBy("asin")
					.compile(),
			);
			for (const r of fbaRows) {
				// Unreachable: `"doc"->>'asin' = ANY(...)` is never true for a null.
				if (r.asin === null) continue;
				fbaMap.set(r.asin, { inventoryFba: Number(r.inventoryFba) || 0, inbound: Number(r.inbound) || 0 });
			}

			// Q5 — FBM inventory (best-effort)
			const fbmMap = new Map<string, number>();
			yield* Effect.gen(function* () {
				const fbmRows = yield* runCompiled(sql, () =>
					db
						.selectFrom((eb) =>
							eb
								.selectFrom("amzreport_MERCHANT_LISTINGS_ALL")
								.select((eb2) => [
									jsonbText(eb2.ref("doc"), "asin1").as("asin"),
									"sellerSku",
									// The key is (merchantId, marketplaceId, sellerSku) and the WHERE below filters
									// merchantId and marketplaceId, so each group holds one row and MAX reads it.
									eb2
										.cast<number | null>(
											eb2.fn.max<number | null>(
												eb2.fn.coalesce(jsonbInt(eb2.ref("doc"), "quantity"), ksql.lit(0)),
											),
											"integer",
										)
										.as("skuQty"),
								])
								.where("deletedAt", "is", null)
								.where((eb2) => eb2(jsonbText(eb2.ref("doc"), "fulfillment-channel"), "=", "DEFAULT"))
								.where("merchantId", "=", merchantId)
								.where("marketplaceId", "=", marketplaceId)
								.where((eb2) =>
									eb2(jsonbText(eb2.ref("doc"), "asin1"), "=", eb2.fn.any(ksql.val(topAsins))),
								)
								.groupBy((eb2) => [jsonbText(eb2.ref("doc"), "asin1"), eb2.ref("sellerSku")])
								.as("t"),
						)
						.select((eb) => [
							"asin",
							eb.cast<number | null>(eb.fn.sum<number | null>("skuQty"), "integer").as("inventoryFbm"),
						])
						.groupBy("asin")
						.compile(),
				);
				for (const r of fbmRows) {
					// Unreachable: the inner query's `"doc"->>'asin1' = ANY(...)` excludes nulls.
					if (r.asin === null) continue;
					fbmMap.set(r.asin, Number(r.inventoryFbm) || 0);
				}
			}).pipe(Effect.catchIf(isMissingRelationOrColumn, () => Effect.void /* best-effort */));

			// Q6 — family / label (best-effort)
			const familyMap = new Map<string, { family: string; label: string }>();
			yield* Effect.gen(function* () {
				const familyRows = yield* runCompiled(sql, () =>
					db
						.selectFrom("brand_config_amazon_asin as aa")
						.leftJoin("brand_config_amazon_family as af", "af.family", "aa.family")
						.select([
							"aa.asin",
							"aa.family",
							"aa.labelInFamily",
							"aa.countryToLabelInFamily",
							"aa.labelStandalone",
							"aa.msku",
							"af.label as familyLabel",
						])
						.where((eb) => eb("aa.asin", "=", eb.fn.any(ksql.val(topAsins))))
						.compile(),
				);
				for (const r of familyRows) {
					// `countryToLabelInFamily` is `jsonb`, so the inferred type is `JsonValue`
					// — narrow it rather than assert. `amzlibraryapp`'s reader of the same
					// column does the same (`asRecord` then `strOrNull`, see
					// `amzlibraryapp/src/lib/queries/family.ts:91`).
					const ctlif = r.countryToLabelInFamily;
					const override =
						typeof ctlif === "object" && ctlif !== null && !Array.isArray(ctlif) ? ctlif[site] : undefined;
					const label =
						(typeof override === "string" ? override : null) ??
						r.labelInFamily ??
						r.labelStandalone ??
						r.msku ??
						r.asin;
					familyMap.set(r.asin, { family: r.family ?? MISSING_FAMILY, label });
				}
			}).pipe(
				Effect.catchIf(isMissingRelationOrColumn, () =>
					Effect.sync(() => {
						for (const a of topAsins) familyMap.set(a, { family: "**ERROR**", label: a });
					}),
				),
			);

			// Compute velocity & runway per ASIN
			for (const asin of topAsins) {
				const units = unitsByAsin.get(asin)!;
				const fba = fbaMap.get(asin) ?? { inventoryFba: 0, inbound: 0 };
				const inventoryFbm = fbmMap.get(asin) ?? 0;
				const fam = familyMap.get(asin) ?? { family: MISSING_FAMILY, label: asin };
				const pAsin = parentAsinMap.get(asin) ?? null;

				const unitsDaily = units.unitsVelocity / velocityDays;

				const totalInventory = fba.inventoryFba + inventoryFbm;
				const runway = unitsDaily > 0 ? Math.min(9999, Math.round(totalInventory / unitsDaily)) : null;
				const runwayWithInbound =
					unitsDaily > 0 ? Math.min(9999, Math.round((totalInventory + fba.inbound) / unitsDaily)) : null;

				allRows.push({
					merchantId,
					country: site,
					asin,
					parentAsin: pAsin,
					family: fam.family,
					label: fam.label,
					units1d: units.units1d,
					units7d: units.units7d,
					units28d: units.units28d,
					unitsPerDay: unitsDaily,
					inventoryFba: fba.inventoryFba,
					inventoryFbm,
					inbound: fba.inbound,
					runway,
					runwayWithInbound,
				});
			}
		}

		return allRows;
	});
}
