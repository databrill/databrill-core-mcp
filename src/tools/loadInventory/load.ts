/**
 * Current Amazon stock per FNSKU, with sales velocity, runway and ad spend per ASIN and per family. Facts only: the
 * reader decides what a runway means for advertising.
 *
 * The velocity and runway arithmetic is `inventoryRunway.ts`, whose authoritative file is in the monorepo's
 * `services/shared/`. Units come from the canonical Sales & Traffic and orders readers, and spend from `loadAds`.
 *
 * Every store is summarised on its own: stock, units and spend are never added across merchants or marketplaces.
 */
import {
	type CanonicalQueryRunner,
	createCanonicalQueryBuilder,
	MISSING_FAMILY,
	probeRelations,
} from "@jsr/databrill__core-pg-kysely/canonical";
import { Array, Effect, Result } from "effect";
import { sql as ksql } from "kysely";
import type { Sql } from "postgres";
import { calcAsinFamily, calcCountryOverride } from "../../calcAsinFamily.ts";
import { catalogRows } from "../../catalogRows.ts";
import { currentDateTime } from "../../currentDateTime.ts";
import { groupByWith } from "../../groupByWith.ts";
import { makeCompositeKey } from "../../makeCompositeKey.ts";
import { type ResolvedStore, resolveStores } from "../../resolveStores.ts";
import { runCompiled } from "../../runCompiled.ts";
import { makeLoaderQueryRunner } from "../../runLoaderStatement.ts";
import { jsonbInt, jsonbText } from "../../sqlJson.ts";
import { loadAds, UNRESOLVED_ASIN } from "../loadAds/loadAds.ts";
import { calcStoreTodays, parseLimit, parseProductTokens, parseStores } from "../loadAmazonFbaStockouts/load.ts";
import { addDaysToIsoDate } from "../loadAmazonFbaStockouts/loadStockoutsFromFbaLedger.ts";
import { loadStoreSales } from "./loadSales.ts";
import { makeReadOptional, type ReadOptional } from "./readOptional.ts";
import {
	ADS_TABLES,
	CATALOG_TABLE,
	FAMILY_TABLE,
	IDENTITY_TABLE,
	LISTINGS_TABLE,
	SOURCE_TABLES,
	type SourceTable,
	STOCK_TABLE,
} from "./sourceTables.ts";
import {
	type AsinInventory,
	type MerchantFulfilledListing,
	type StoreInventory,
	summarizeAsin,
	summarizeFamily,
} from "./summarizeInventory.ts";
import type {
	InventoryAsinRow,
	InventoryDateRange,
	InventoryFamilyRow,
	InventoryRowCount,
	InventoryRunway,
	InventoryStockRow,
	InventoryStoreMeta,
	LoadInventoryParams,
	LoadInventoryResult,
} from "./types.ts";

type CanonicalDb = ReturnType<typeof createCanonicalQueryBuilder>;

const DEFAULT_VELOCITY_DAYS = 7;
const MAX_VELOCITY_DAYS = 28;

const SOURCE =
	"Amazon FBA inventory summaries; Amazon merchant listings; Amazon Sales & Traffic and orders reports; Amazon Ads";

const GRAIN =
	"data: one row per merchant, marketplace and FNSKU, stock only. asins: one row per merchant, marketplace and " +
	"ASIN, with stock, units, runway and ad spend counted once. families: one row per merchant, marketplace and family.";

const NOTES: readonly string[] = [
	"null means unknown, never zero.",
	"available is fulfillable FBA units plus merchant-fulfilled units. Reserved, unfulfillable and future supply are " +
		"in no total. It is null when either stock source has nothing stored for the store, when the ASIN has a row in " +
		"neither, or when one of its quantities was not reported. inbound is null when the ASIN has no FBA row. A " +
		"family's figure is null when it is null for one of its ASINs; asinsWithUnknownStock counts those whose " +
		"available is null.",
	"velocityPerDay is unitsSold divided by velocityDays, whatever number of those days had sales. runwayDays is " +
		"available divided by velocityPerDay, unrounded, and null when either is unknown or nothing sold; " +
		"noRecentSales tells the two apart. An ASIN out of stock for the whole window has noRecentSales true.",
	"The window is the velocityDays days ending on the last completed local day that sales data covers; dateLast " +
		"before dateLastCompleted means sales data is behind. Sales & Traffic is read up to its last usable day and " +
		"orders after it. When neither source reaches the window, both date ranges and all sales figures are null.",
	"adSpend covers the same dateFirst to dateLast. Days after adDateLast have no ad data yet, so divide by the days " +
		"up to adDateLast for a daily figure. Sponsored Brands spend that names no product counts for the ad's first " +
		"product, as in loadAds.",
	"Where one FBA stock pool serves several marketplaces, as Amazon's Pan-European FBA does, Amazon reports the " +
		"whole pool on each of them. Never add stock across those marketplaces; each one's runway sets the shared " +
		"stock against its own sales alone and reads longer than the stock supports.",
	"A family total can look healthy while one of its ASINs is out of stock: read asinsOutOfStock, " +
		"asinsOutOfStockWithSales and shortestRunwayDays, which are counted before any row limit.",
	"observedAt is per FNSKU: a row Amazon stopped reporting keeps its last quantities and its old observedAt.",
];

export function parseVelocityDays(value: number | undefined): Result.Result<number, Error> {
	const days = value ?? DEFAULT_VELOCITY_DAYS;
	if (!Number.isInteger(days) || days < 1 || days > MAX_VELOCITY_DAYS) {
		return Result.fail(new Error(`velocityDays must be an integer from 1 to ${MAX_VELOCITY_DAYS}`));
	}
	return Result.succeed(days);
}

/** Load current stock, velocity, runway and ad spend of the selected stores using an injected connection. */
export function loadInventory(params: LoadInventoryParams, pool: Sql): Effect.Effect<LoadInventoryResult, Error> {
	return Effect.gen(function* () {
		const sql = yield* makeLoaderQueryRunner(pool);
		const storesSpec = yield* Effect.fromResult(parseStores(params.stores));
		const velocityDays = yield* Effect.fromResult(parseVelocityDays(params.velocityDays));
		const limit = yield* Effect.fromResult(parseLimit(params.limit));
		const tokens = parseProductTokens(params.products);

		const stores = yield* resolveStores(storesSpec, sql);
		const storeTodays = yield* Effect.fromResult(calcStoreTodays(stores, yield* currentDateTime));

		const db = createCanonicalQueryBuilder();
		const present = yield* probeRelations(db, sql, [...SOURCE_TABLES]);
		const missingTables = new Set<SourceTable>(SOURCE_TABLES.filter((table) => !present.has(table)));
		const readOptional = makeReadOptional(missingTables);

		const stock = yield* loadStock({ sql, db, readOptional, stores });
		const listings = yield* loadListings({ sql, db, readOptional, stores });

		const storeFacts: StoreFacts[] = [];
		for (const { store, today } of storeTodays) {
			const dateLastCompleted = addDaysToIsoDate(today, -1);
			const sales = yield* loadStoreSales({
				sql,
				db,
				readOptional,
				store,
				days: velocityDays,
				dateLastCompleted,
			});
			const ads = yield* loadStoreAdSpend({ pool, readOptional, store, dates: sales });
			const key = storeKey(store);
			storeFacts.push({
				stockRows: stock.get(key) ?? [],
				listings: listings.get(key) ?? { count: 0, merchantFulfilled: [] },
				adDateLast: ads.adDateLast,
				adSpendWithoutAsin: ads.spendWithoutAsin,
				dateLastCompleted,
				sales,
				inventory: {
					store,
					velocityDays,
					isFbaStockKnown: stock.has(key),
					isMerchantFulfilledStockKnown: listings.has(key),
					unitsByAsin: sales.unitsByAsin,
					adSpendByAsin: ads.spendByAsin,
				},
			});
		}

		const asins = [...new Set(storeFacts.flatMap(listAsins))];
		const parentAsins = yield* loadParentAsins({ sql, db, readOptional, stores, asins });
		const familyConfigs = yield* loadFamilyConfigs({ sql, db, readOptional, asins });

		const matchedTokens = new Set<string>();
		function isSelected(names: readonly (string | null)[]): boolean {
			const matched = tokens.filter((token) => names.includes(token));
			for (const token of matched) {
				matchedTokens.add(token);
			}
			return tokens.length === 0 || matched.length > 0;
		}

		const stockWithoutAsin: InventoryStockRow[] = [];
		const asinEntries: { readonly row: InventoryAsinRow; readonly stockRows: readonly InventoryStockRow[] }[] = [];
		const familyRows: InventoryFamilyRow[] = [];
		for (const facts of storeFacts) {
			const { countryCode } = facts.inventory.store;
			const items: AsinInventory[] = [];
			for (const asin of listAsins(facts)) {
				const config = familyConfigs?.get(asin);
				const item: AsinInventory = {
					asin,
					parentAsin: parentAsins.get(makeCompositeKey(asin, countryCode)) ?? null,
					family:
						familyConfigs === null ? null : (calcAsinFamily(config ?? {}, countryCode) ?? MISSING_FAMILY),
					label:
						calcCountryOverride(config?.countryToLabelInFamily, countryCode) ??
						config?.labelInFamily ??
						config?.labelStandalone ??
						null,
					stockRows: facts.stockRows.filter((row) => row.asin === asin),
					listings: facts.listings.merchantFulfilled.filter((listing) => listing.asin === asin),
				};
				const names = [
					asin,
					item.parentAsin,
					item.family,
					...item.stockRows.flatMap(listStockNames),
					...item.listings.map((listing) => listing.sellerSku),
				];
				if (isSelected(names)) {
					items.push(item);
				}
			}
			stockWithoutAsin.push(
				...facts.stockRows.filter((row) => row.asin === null && isSelected(listStockNames(row))),
			);
			asinEntries.push(
				...items.map((item) => ({ row: summarizeAsin(facts.inventory, item), stockRows: item.stockRows })),
			);
			const itemsByFamily = groupByWith(
				items,
				(item) => item.family ?? undefined,
				(group) => group,
			);
			for (const [family, group] of Object.entries(itemsByFamily)) {
				familyRows.push(summarizeFamily(facts.inventory, family, group));
			}
		}

		asinEntries.sort((a, b) => compareByUrgency(a.row, b.row, (row) => (row.available === 0 ? 0 : row.runwayDays)));
		familyRows.sort((a, b) => compareByUrgency(a, b, (row) => row.shortestRunwayDays));
		const asinRows = asinEntries.map((entry) => entry.row);
		// Stock with no ASIN comes first: no other collection shows it.
		const stockRows = [...stockWithoutAsin, ...asinEntries.flatMap((entry) => entry.stockRows)];

		const rows = {
			data: calcRowCount(stockRows, limit),
			asins: calcRowCount(asinRows, limit),
			families: calcRowCount(familyRows, limit),
		};
		return {
			meta: {
				source: SOURCE,
				grain: GRAIN,
				velocityDays,
				stores: storeFacts.map(calcStoreMeta),
				limit,
				// Every family has an ASIN row, so families is never cut when asins is not.
				isTruncated: rows.data.isTruncated || rows.asins.isTruncated,
				rows,
				unmatchedProducts: tokens.filter((token) => !matchedTokens.has(token)),
				missingTables: [...missingTables],
				notes: NOTES,
			},
			data: stockRows.slice(0, limit),
			asins: asinRows.slice(0, limit),
			families: familyRows.slice(0, limit),
		};
	});
}

interface StoreListings {
	readonly count: number;
	readonly merchantFulfilled: readonly MerchantFulfilledListing[];
}

interface StoreFacts {
	readonly stockRows: readonly InventoryStockRow[];
	readonly listings: StoreListings;
	readonly sales: InventoryDateRange & {
		readonly salesReportDates: InventoryDateRange | null;
		readonly ordersDates: InventoryDateRange | null;
	};
	readonly adDateLast: string | null;
	readonly adSpendWithoutAsin: number | null;
	readonly dateLastCompleted: string;
	readonly inventory: StoreInventory;
}

interface ReadInput {
	readonly sql: CanonicalQueryRunner;
	readonly db: CanonicalDb;
	readonly readOptional: ReadOptional;
}

function storeKey(store: { readonly merchantId: string; readonly marketplaceId: string }): string {
	return makeCompositeKey(store.merchantId, store.marketplaceId);
}

function listMerchantIds(stores: readonly ResolvedStore[]): readonly string[] {
	return [...new Set(stores.map((store) => store.merchantId))];
}

/** Every ASIN any source of the store names, so that one without stock, sales or a listing still has a row. */
function listAsins(facts: StoreFacts): readonly string[] {
	const names = [
		...facts.stockRows.map((row) => row.asin),
		...facts.listings.merchantFulfilled.map((listing) => listing.asin),
		...(facts.inventory.unitsByAsin?.keys() ?? []),
		...(facts.inventory.adSpendByAsin?.keys() ?? []),
	];
	return [...new Set(names.filter((asin) => asin !== null))].sort();
}

function listStockNames(row: InventoryStockRow): readonly string[] {
	return [row.fnsku, ...(row.sellerSkus ?? [])];
}

/** Rows that sell or spend first, then the shortest runway, unknown runways last; ties keep the order of the stores. */
function compareByUrgency<Row extends InventoryRunway>(a: Row, b: Row, runwayOf: (row: Row) => number | null): number {
	const isActive = (row: Row) => (row.unitsSold ?? 0) > 0 || (row.adSpend ?? 0) > 0;
	if (isActive(a) !== isActive(b)) {
		return isActive(a) ? -1 : 1;
	}
	const runwayA = runwayOf(a);
	const runwayB = runwayOf(b);
	if (runwayA === null || runwayB === null) {
		return Number(runwayA === null) - Number(runwayB === null);
	}
	return runwayA - runwayB;
}

function calcRowCount(rows: readonly unknown[], limit: number): InventoryRowCount {
	return {
		rowCount: Math.min(rows.length, limit),
		matchedCount: rows.length,
		isTruncated: rows.length > limit,
	};
}

function calcStoreMeta(facts: StoreFacts): InventoryStoreMeta {
	const { store } = facts.inventory;
	const observed = facts.stockRows.map((row) => row.observedAt).filter((time) => time !== null);
	return {
		merchantId: store.merchantId,
		marketplaceId: store.marketplaceId,
		countryCode: store.countryCode,
		dateLastCompleted: facts.dateLastCompleted,
		dateFirst: facts.sales.dateFirst,
		dateLast: facts.sales.dateLast,
		salesReportDates: facts.sales.salesReportDates,
		ordersDates: facts.sales.ordersDates,
		adDateLast: facts.adDateLast,
		adSpendWithoutAsin: facts.adSpendWithoutAsin,
		fnskuCount: facts.stockRows.length,
		fbaObservedAtLast: observed.sort().at(-1) ?? null,
		listingCount: facts.listings.count,
		merchantFulfilledWithoutAsin: facts.listings.merchantFulfilled.filter((listing) => listing.asin === null)
			.length,
	};
}

/** The stock rows of each store that has any, each with every seller SKU of its FNSKU. */
function loadStock(
	input: ReadInput & { readonly stores: Array.NonEmptyReadonlyArray<ResolvedStore> },
): Effect.Effect<ReadonlyMap<string, readonly InventoryStockRow[]>, Error> {
	return Effect.gen(function* () {
		const { sql, db, readOptional, stores } = input;
		const rows =
			(yield* readOptional(
				[STOCK_TABLE],
				runCompiled(sql, () =>
					db
						.selectFrom("amzfact_fnsku_fbaInventory_latest")
						.select([
							"merchantId",
							"marketplaceId",
							"fnsku",
							"asin",
							"condition",
							"fulfillableQuantity",
							"inboundWorkingQuantity",
							"inboundShippedQuantity",
							"inboundReceivingQuantity",
							"totalReservedQuantity",
							"totalUnfulfillableQuantity",
							"futureSupplyBuyableQuantity",
						])
						.select((eb) =>
							ksql<
								string | null
							>`to_char(GREATEST(${eb.ref("observedAtPoll")}, ${eb.ref("observedAtStream")}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`.as(
								"observedAt",
							),
						)
						.where((eb) =>
							eb(
								eb.refTuple("merchantId", "marketplaceId"),
								"in",
								stores.map((store) => eb.tuple(store.merchantId, store.marketplaceId)),
							),
						)
						.orderBy("fnsku")
						.compile(),
				),
			)) ?? [];
		const identities = yield* readOptional(
			[IDENTITY_TABLE],
			runCompiled(sql, () =>
				db
					.selectFrom("amzfact_sku_identity")
					.select(["merchantId", "fnsku", "sku"])
					.where("merchantId", "in", listMerchantIds(stores))
					.where((eb) => eb("fnsku", "=", eb.fn.any(ksql.val([...new Set(rows.map((row) => row.fnsku))]))))
					.orderBy("sku")
					.$narrowType<{ fnsku: string }>()
					.compile(),
			),
		);
		const skusByFnsku = new Map<string, string[]>();
		for (const { merchantId, fnsku, sku } of identities ?? []) {
			const key = makeCompositeKey(merchantId, fnsku);
			skusByFnsku.set(key, [...(skusByFnsku.get(key) ?? []), sku]);
		}

		const out = new Map<string, readonly InventoryStockRow[]>();
		for (const store of stores) {
			const storeRows = rows
				.filter((row) => storeKey(row) === storeKey(store))
				.map((row) => ({
					...row,
					countryCode: store.countryCode,
					sellerSkus:
						identities === null
							? null
							: (skusByFnsku.get(makeCompositeKey(row.merchantId, row.fnsku)) ?? []),
				}));
			if (storeRows.length > 0) {
				out.set(storeKey(store), storeRows);
			}
		}
		return out;
	});
}

/** The listings of each store that has any: how many, and those the merchant fulfils. */
function loadListings(
	input: ReadInput & { readonly stores: Array.NonEmptyReadonlyArray<ResolvedStore> },
): Effect.Effect<ReadonlyMap<string, StoreListings>, Error> {
	return Effect.gen(function* () {
		const { sql, db, readOptional, stores } = input;
		const rows =
			(yield* readOptional(
				[LISTINGS_TABLE],
				runCompiled(sql, () =>
					db
						.selectFrom("amzreport_MERCHANT_LISTINGS_ALL")
						.select((eb) => [
							"merchantId",
							"marketplaceId",
							"sellerSku",
							jsonbText(eb.ref("doc"), "asin1").as("asin"),
							jsonbInt(eb.ref("doc"), "quantity").as("quantity"),
							jsonbText(eb.ref("doc"), "fulfillment-channel").as("channel"),
						])
						.where("deletedAt", "is", null)
						.where((eb) =>
							eb(
								eb.refTuple("merchantId", "marketplaceId"),
								"in",
								stores.map((store) => eb.tuple(store.merchantId, store.marketplaceId)),
							),
						)
						.compile(),
				),
			)) ?? [];
		// Some marketplaces' listings report has no ASIN column; the SKU mapping has it.
		const skusWithoutAsin = rows
			.filter((row) => row.channel === "DEFAULT" && !row.asin)
			.map((row) => row.sellerSku);
		const identities =
			skusWithoutAsin.length === 0
				? []
				: ((yield* readOptional(
						[IDENTITY_TABLE],
						runCompiled(sql, () =>
							db
								.selectFrom("amzfact_sku_identity")
								.select(["merchantId", "sku", "asin"])
								.where("merchantId", "in", listMerchantIds(stores))
								.where((eb) => eb("sku", "=", eb.fn.any(ksql.val(skusWithoutAsin))))
								.compile(),
						),
					)) ?? []);
		const asinBySku = new Map(identities.map((row) => [makeCompositeKey(row.merchantId, row.sku), row.asin]));

		const out = new Map<string, { count: number; merchantFulfilled: MerchantFulfilledListing[] }>();
		for (const row of rows) {
			const key = storeKey(row);
			const listings = out.get(key) ?? { count: 0, merchantFulfilled: [] };
			listings.count += 1;
			if (row.channel === "DEFAULT") {
				listings.merchantFulfilled.push({
					sellerSku: row.sellerSku,
					asin: row.asin || (asinBySku.get(makeCompositeKey(row.merchantId, row.sellerSku)) ?? null),
					quantity: row.quantity,
				});
			}
			out.set(key, listings);
		}
		return out;
	});
}

interface StoreAdSpend {
	readonly adDateLast: string | null;
	readonly spendByAsin: ReadonlyMap<string, number> | null;
	readonly spendWithoutAsin: number | null;
}

/** Ad spend per advertised ASIN from `loadAds`; unknown when the store's ad data ends before the window. */
function loadStoreAdSpend(input: {
	readonly pool: Sql;
	readonly readOptional: ReadOptional;
	readonly store: ResolvedStore;
	readonly dates: InventoryDateRange;
}): Effect.Effect<StoreAdSpend, Error> {
	return Effect.gen(function* () {
		const { pool, readOptional, store, dates } = input;
		const ads = yield* readOptional(
			ADS_TABLES,
			loadAds(
				{
					stores: `${store.merchantId}-${store.marketplaceId}`,
					when: `${dates.dateFirst}/${dates.dateLast}`,
					groupBy: "asin",
				},
				pool,
			),
		);
		const adDateLast = ads?.meta.dateDataLatest ?? null;
		if (ads === null || adDateLast === null || adDateLast < dates.dateFirst) {
			return { adDateLast, spendByAsin: null, spendWithoutAsin: null };
		}
		const spendByAsin = new Map<string, number>();
		for (const row of ads.data) {
			const spend = Number(row["spend"]);
			if (spend > 0) {
				spendByAsin.set(String(row["asin"]), spend);
			}
		}
		const spendWithoutAsin = spendByAsin.get(UNRESOLVED_ASIN) ?? 0;
		spendByAsin.delete(UNRESOLVED_ASIN);
		return { adDateLast, spendByAsin, spendWithoutAsin };
	});
}

/** The catalog's parent ASIN per ASIN and country. */
function loadParentAsins(
	input: ReadInput & {
		readonly stores: readonly ResolvedStore[];
		readonly asins: readonly string[];
	},
): Effect.Effect<ReadonlyMap<string, string | null>, Error> {
	const { sql, db, readOptional, stores, asins } = input;
	return Effect.map(
		readOptional(
			[CATALOG_TABLE],
			runCompiled(sql, () =>
				db
					.selectFrom(catalogRows().as("catalog"))
					.select(["asin", "country", "parent_asin"])
					.where("country", "in", [...new Set(stores.map((store) => store.countryCode))])
					.where((eb) => eb("asin", "=", eb.fn.any(ksql.val([...asins]))))
					.compile(),
			),
		),
		(rows) => new Map((rows ?? []).map((row) => [makeCompositeKey(row.asin, row.country), row.parent_asin])),
	);
}

interface FamilyConfig {
	readonly family: string | null;
	readonly locationToFamily: unknown;
	readonly labelInFamily: string | null;
	readonly countryToLabelInFamily: unknown;
	readonly labelStandalone: string | null;
}

function loadFamilyConfigs(
	input: ReadInput & { readonly asins: readonly string[] },
): Effect.Effect<ReadonlyMap<string, FamilyConfig> | null, Error> {
	const { sql, db, readOptional, asins } = input;
	return Effect.map(
		readOptional(
			[FAMILY_TABLE],
			runCompiled(sql, () =>
				db
					.selectFrom("brand_config_amazon_asin")
					.select([
						"asin",
						"family",
						"locationToFamily",
						"labelInFamily",
						"countryToLabelInFamily",
						"labelStandalone",
					])
					.where((eb) => eb("asin", "=", eb.fn.any(ksql.val([...asins]))))
					.compile(),
			),
		),
		(rows) => (rows === null ? null : new Map(rows.map((row) => [row.asin, row]))),
	);
}
