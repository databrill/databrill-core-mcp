/** The tables each source of `loadInventory` reads. */

export const STOCK_TABLE = "amzfact_fnsku_fbaInventory_latest";
export const LISTINGS_TABLE = "amzreport_MERCHANT_LISTINGS_ALL";
export const IDENTITY_TABLE = "amzfact_sku_identity";
export const CATALOG_TABLE = "amzspapi_catalog_items_v20220401__catalogitem";
export const FAMILY_TABLE = "brand_config_amazon_asin";

/** The tables each canonical reader needs besides `amazon_store`, which resolving the stores already reads. */
export const REPORT_TABLES = ["amzreport_SALES_AND_TRAFFIC__skuByDay"] as const;
export const ORDERS_TABLES = ["amzreport_ALL_ORDERS", "amazon_marketplace", "fx_ecb_rate_history"] as const;

/** The tables `loadAds` reads for a grouping by ASIN. */
export const ADS_TABLES = [
	"amzadapi_reports_v1__search_asin_placement__byDay",
	"amzadapi_reports_v1__product01__byDay",
	"amzadapi_exports_v1__ad",
] as const;

/** Every table whose absence leaves part of the answer unknown. */
export const SOURCE_TABLES = [
	STOCK_TABLE,
	LISTINGS_TABLE,
	IDENTITY_TABLE,
	...REPORT_TABLES,
	...ORDERS_TABLES,
	...ADS_TABLES,
	CATALOG_TABLE,
	FAMILY_TABLE,
] as const;

export type SourceTable = (typeof SOURCE_TABLES)[number];
