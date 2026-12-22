/**
 * Profitability compute — ported from the original
 * `listingAnalysis/economics.ts`. Pure: no DB, no marketplace coupling.
 * The advertising rates cover all included ad types; the reference limits CPC
 * and conversion rate to Sponsored Products. Profitability credits halo-out
 * from Amazon's per-advertised-ASIN salesHalo metric. The reference attributes
 * campaign halo-out to a dominant advertised ASIN, so halo profit can differ.
 *
 * Needs per-ASIN cost inputs (price/COGS/fees) supplied by the caller, who reads
 * them from the client DB (`amzreport_FBA_FEE_PREVIEW` and the `UNIT_COGS`
 * attribute of `brand_config_amazon_attributes`); the tool does not read them.
 * When no economics input is given, margins are zero and `source` is "missing".
 */

import { Effect, Schema } from "effect";

/** One ASIN's cost inputs as the caller passes them. A missing field counts as 0, and referralPct as 0.15. */
const CostInputSchema = Schema.Struct({
	price: Schema.optional(Schema.Number),
	cogs: Schema.optional(Schema.Number),
	fbaPickPack: Schema.optional(Schema.Number),
	referralPct: Schema.optional(Schema.Number), // a fraction: 0.15 is a common Amazon referral fee rate
	storage: Schema.optional(Schema.Number),
});

/** `perAsin` may be omitted, as when every ASIN takes `familyDefault`. */
export const EconomicsInputSchema = Schema.Struct({
	perAsin: Schema.Record(Schema.String, CostInputSchema).pipe(Schema.withDecodingDefaultType(Effect.succeed({}))),
	familyDefault: Schema.optional(CostInputSchema),
});

export type EconomicsInput = typeof EconomicsInputSchema.Type;

type EconomicsSource = "sheet" | "default" | "missing";

/** Ad totals per advertised ASIN — the rollup `computeEconomics` consumes. */
export interface AdvertisedAsinRollup {
	readonly asin: string;
	readonly totalSpend: number;
	readonly totalDirectOrders: number;
	readonly totalDirectUnits: number;
	readonly totalDirectRev: number;
	readonly totalHaloRevIn: number;
	readonly totalHaloRevOut: number;
	readonly totalHaloUnitsIn: number;
	readonly totalHaloUnitsOut: number;
	readonly avgCpc: number;
	readonly avgCr: number; // orders per click, percent
	readonly avgUnitsPerClickPct: number;
	readonly avgAcos: number; // percent
	readonly avgRoas: number;
}

/** The per-unit monetary fields divide by direct ad-attributed units. */
export interface PerUnitEconomics {
	asin: string;
	price: number;
	cogs: number;
	fbaPickPack: number;
	referralFee: number;
	storage: number;
	netBeforeAds: number;
	netMarginPct: number;
	avgAdCostPerUnit: number;
	netPerAdUnitNoHalo: number;
	haloProfitPerAdUnit: number;
	netPerAdUnitWithHalo: number;
	source: EconomicsSource;
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

export function computeEconomics(
	advertisedAsins: AdvertisedAsinRollup[],
	economics: EconomicsInput | null,
	familyMarginOverridePct?: number,
): PerUnitEconomics[] {
	if (!economics) {
		return advertisedAsins.map((a) => ({
			asin: a.asin,
			price: 0,
			cogs: 0,
			fbaPickPack: 0,
			referralFee: 0,
			storage: 0,
			netBeforeAds: 0,
			netMarginPct: 0,
			avgAdCostPerUnit: 0,
			netPerAdUnitNoHalo: 0,
			haloProfitPerAdUnit: 0,
			netPerAdUnitWithHalo: 0,
			source: "missing",
		}));
	}

	return advertisedAsins.map((a) => {
		const e = economics.perAsin[a.asin] ?? economics.familyDefault ?? null;
		const source: EconomicsSource = economics.perAsin[a.asin] ? "sheet" : e ? "default" : "missing";
		const price = e?.price ?? 0;
		const cogs = e?.cogs ?? 0;
		const fbaPickPack = e?.fbaPickPack ?? 0;
		const referralPct = e?.referralPct ?? 0.15;
		const storage = e?.storage ?? 0;
		const referralFee = round2(price * referralPct);
		const netBeforeAds = round2(price - cogs - fbaPickPack - referralFee - storage);
		const netMarginPct = price > 0 ? round2((netBeforeAds / price) * 100) : 0;
		const avgAdCostPerUnit = a.totalDirectUnits > 0 ? round2(a.totalSpend / a.totalDirectUnits) : 0;
		const netPerAdUnitNoHalo = round2(netBeforeAds - avgAdCostPerUnit);
		const familyMarginPct = familyMarginOverridePct ?? netMarginPct;
		const haloRevPerAdUnit = a.totalDirectUnits > 0 ? a.totalHaloRevOut / a.totalDirectUnits : 0;
		const haloProfitPerAdUnit = round2(haloRevPerAdUnit * (familyMarginPct / 100));
		const netPerAdUnitWithHalo = round2(netPerAdUnitNoHalo + haloProfitPerAdUnit);
		return {
			asin: a.asin,
			price,
			cogs,
			fbaPickPack,
			referralFee,
			storage,
			netBeforeAds,
			netMarginPct,
			avgAdCostPerUnit,
			netPerAdUnitNoHalo,
			haloProfitPerAdUnit,
			netPerAdUnitWithHalo,
			source,
		};
	});
}
