/** Per-ASIN and per-family summaries of one store's stock, sales and ad spend. */
import { calcCompleteSum, calcStockRunway } from "../../inventoryRunway.ts";
import type { ResolvedStore } from "../../resolveStores.ts";
import type { InventoryAsinRow, InventoryFamilyRow, InventoryRunway, InventoryStockRow } from "./types.ts";

/** One merchant-fulfilled listing. */
export interface MerchantFulfilledListing {
	readonly sellerSku: string;
	readonly asin: string | null;
	readonly quantity: number | null;
}

/** What one store's sources say. A source that could not be read is null, or false for the two stock sources. */
export interface StoreInventory {
	readonly store: ResolvedStore;
	readonly velocityDays: number;
	readonly isFbaStockKnown: boolean;
	readonly isMerchantFulfilledStockKnown: boolean;
	readonly unitsByAsin: ReadonlyMap<string, number | null> | null;
	readonly adSpendByAsin: ReadonlyMap<string, number> | null;
}

/** One ASIN of a store with the rows its figures come from. */
export interface AsinInventory {
	readonly asin: string;
	readonly parentAsin: string | null;
	readonly family: string | null;
	readonly label: string | null;
	readonly stockRows: readonly InventoryStockRow[];
	readonly listings: readonly MerchantFulfilledListing[];
}

export function summarizeAsin(source: StoreInventory, item: AsinInventory): InventoryAsinRow {
	return {
		merchantId: source.store.merchantId,
		marketplaceId: source.store.marketplaceId,
		countryCode: source.store.countryCode,
		asin: item.asin,
		parentAsin: item.parentAsin,
		family: item.family,
		label: item.label,
		fulfillable: calcCompleteSum(item.stockRows.map((row) => row.fulfillableQuantity)),
		reserved: calcCompleteSum(item.stockRows.map((row) => row.totalReservedQuantity)),
		merchantFulfilled: calcCompleteSum(item.listings.map((listing) => listing.quantity)),
		...calcInventoryRunway(source, [item]),
	};
}

/** The family's totals over all its ASINs, with the shortages those totals would hide. */
export function summarizeFamily(
	source: StoreInventory,
	family: string,
	items: readonly AsinInventory[],
): InventoryFamilyRow {
	const asins = items.map((item) => summarizeAsin(source, item));
	const outOfStock = asins.filter((row) => row.available === 0);
	let shortest: { readonly days: number; readonly asin: string } | null = null;
	for (const row of asins) {
		if (row.runwayDays !== null && (shortest === null || row.runwayDays < shortest.days)) {
			shortest = { days: row.runwayDays, asin: row.asin };
		}
	}
	return {
		merchantId: source.store.merchantId,
		marketplaceId: source.store.marketplaceId,
		countryCode: source.store.countryCode,
		family,
		asinCount: asins.length,
		asinsOutOfStock: outOfStock.length,
		asinsOutOfStockWithSales: outOfStock.filter((row) => row.noRecentSales === false).length,
		asinsWithUnknownStock: asins.filter((row) => row.available === null).length,
		shortestRunwayDays: shortest?.days ?? null,
		shortestRunwayAsin: shortest?.asin ?? null,
		...calcInventoryRunway(source, items),
	};
}

/** Available units of one ASIN; unknown when a stock source is, or when neither has a row for it. */
function calcAvailable(source: StoreInventory, item: AsinInventory): number | null {
	return source.isFbaStockKnown && source.isMerchantFulfilledStockKnown
		? calcCompleteSum([
				...item.stockRows.map((row) => row.fulfillableQuantity),
				...item.listings.map((listing) => listing.quantity),
			])
		: null;
}

/** Inbound units of one ASIN; unknown when it has no FBA row. */
function calcInbound(item: AsinInventory): number | null {
	return calcCompleteSum(
		item.stockRows.flatMap((row) => [
			row.inboundWorkingQuantity,
			row.inboundShippedQuantity,
			row.inboundReceivingQuantity,
		]),
	);
}

/** Stock, sales and spend of `items` together. A figure that is unknown for one of them is unknown for all. */
function calcInventoryRunway(source: StoreInventory, items: readonly AsinInventory[]): InventoryRunway {
	const { unitsByAsin, adSpendByAsin } = source;
	const available = calcCompleteSum(items.map((item) => calcAvailable(source, item)));
	const inbound = calcCompleteSum(items.map(calcInbound));
	const unitsSold =
		unitsByAsin === null ? null : calcCompleteSum(items.map(({ asin }) => calcUnits(unitsByAsin, asin)));
	return {
		available,
		inbound,
		unitsSold,
		...calcStockRunway({ unitsSold, days: source.velocityDays, available, inbound }),
		adSpend:
			adSpendByAsin === null
				? null
				: roundToCents(items.reduce((spend, { asin }) => spend + (adSpendByAsin.get(asin) ?? 0), 0)),
		currency: source.store.currency,
	};
}

/** The units of an ASIN; one with no row in a covered window sold none. */
function calcUnits(unitsByAsin: ReadonlyMap<string, number | null>, asin: string): number | null {
	const units = unitsByAsin.get(asin);
	return units === undefined ? 0 : units;
}

function roundToCents(amount: number): number {
	return Math.round(amount * 100) / 100;
}
