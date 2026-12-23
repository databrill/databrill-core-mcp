/** loadInventory: parameters and result. */
import type { SourceTable } from "./sourceTables.ts";

export interface LoadInventoryParams {
	readonly stores: string;
	readonly products?: string | undefined;
	readonly velocityDays?: number | undefined;
	readonly limit?: number | undefined;
}

/** The FBA stock of one FNSKU in one store, as Amazon last reported it. A null quantity was not reported. */
export interface InventoryStockRow {
	readonly merchantId: string;
	readonly marketplaceId: string;
	// mwc-keep wideType: ruled 2026-12-23, `ResolvedStore.countryCode` is a string in every tool
	readonly countryCode: string;
	readonly fnsku: string;
	readonly asin: string | null;
	/** Every seller SKU of the FNSKU; null when the SKU mapping cannot be read. */
	readonly sellerSkus: readonly string[] | null;
	readonly condition: string | null;
	readonly fulfillableQuantity: number | null;
	readonly inboundWorkingQuantity: number | null;
	readonly inboundShippedQuantity: number | null;
	readonly inboundReceivingQuantity: number | null;
	readonly totalReservedQuantity: number | null;
	readonly totalUnfulfillableQuantity: number | null;
	readonly futureSupplyBuyableQuantity: number | null;
	/** When Amazon last reported this FNSKU, UTC. */
	readonly observedAt: string | null;
}

/** Stock against sales, for one ASIN or one family of one store. */
export interface InventoryRunway {
	/** Fulfillable FBA units plus merchant-fulfilled units. */
	readonly available: number | null;
	/** FBA units inbound: working, shipped and receiving. */
	readonly inbound: number | null;
	readonly unitsSold: number | null;
	readonly velocityPerDay: number | null;
	readonly runwayDays: number | null;
	readonly runwayWithInboundDays: number | null;
	readonly noRecentSales: boolean | null;
	readonly adSpend: number | null;
	readonly currency: string;
}

export interface InventoryAsinRow extends InventoryRunway {
	readonly merchantId: string;
	readonly marketplaceId: string;
	// mwc-keep wideType: ruled 2026-12-23, `ResolvedStore.countryCode` is a string in every tool
	readonly countryCode: string;
	readonly asin: string;
	readonly parentAsin: string | null;
	/** `MISSING` when no family is configured; null when the family configuration cannot be read. */
	readonly family: string | null;
	readonly label: string | null;
	readonly fulfillable: number | null;
	readonly reserved: number | null;
	readonly merchantFulfilled: number | null;
}

export interface InventoryFamilyRow extends InventoryRunway {
	readonly merchantId: string;
	readonly marketplaceId: string;
	readonly countryCode: string;
	readonly family: string;
	readonly asinCount: number;
	readonly asinsOutOfStock: number;
	readonly asinsOutOfStockWithSales: number;
	/** ASINs whose available stock is unknown. One is enough to make `available` of this row null. */
	readonly asinsWithUnknownStock: number;
	readonly shortestRunwayDays: number | null;
	readonly shortestRunwayAsin: string | null;
}

export interface InventoryDateRange {
	readonly dateFirst: string;
	readonly dateLast: string;
}

export interface InventoryStoreMeta {
	readonly merchantId: string;
	readonly marketplaceId: string;
	readonly countryCode: string;
	/** Yesterday in the marketplace's time zone. */
	readonly dateLastCompleted: string;
	/** The days units and ad spend are counted over. */
	readonly dateFirst: string;
	readonly dateLast: string;
	/** The days whose units come from the Sales & Traffic report, and from the orders report. */
	readonly salesReportDates: InventoryDateRange | null;
	readonly ordersDates: InventoryDateRange | null;
	/** The latest day with ad data for the store, whatever the window. */
	readonly adDateLast: string | null;
	/** Ad spend of the window that names no ASIN; it is in no row. */
	readonly adSpendWithoutAsin: number | null;
	/** FNSKUs stored for the store; 0 means its FBA stock is unknown. */
	readonly fnskuCount: number;
	readonly fbaObservedAtLast: string | null;
	/** Listings stored for the store; 0 means its merchant-fulfilled stock is unknown. */
	readonly listingCount: number;
	/** Merchant-fulfilled listings with no known ASIN; their stock is in no row. */
	readonly merchantFulfilledWithoutAsin: number;
}

export interface InventoryRowCount {
	readonly rowCount: number;
	readonly matchedCount: number;
	readonly isTruncated: boolean;
}

export interface LoadInventoryResult {
	readonly meta: {
		readonly source: string;
		readonly grain: string;
		readonly velocityDays: number;
		readonly stores: readonly InventoryStoreMeta[];
		readonly limit: number;
		readonly isTruncated: boolean;
		readonly rows: {
			readonly data: InventoryRowCount;
			readonly asins: InventoryRowCount;
			readonly families: InventoryRowCount;
		};
		readonly unmatchedProducts: readonly string[];
		readonly missingTables: readonly SourceTable[];
		readonly notes: readonly string[];
	};
	readonly data: readonly InventoryStockRow[];
	readonly asins: readonly InventoryAsinRow[];
	readonly families: readonly InventoryFamilyRow[];
}
