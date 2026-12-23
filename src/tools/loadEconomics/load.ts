/**
 * loadEconomics — per-advertised-ASIN profitability. Fetches the ad rollup via
 * `loadAds` (groupBy=asin, with halo) and applies `computeEconomics`. The tool
 * does not read the cost inputs (price/COGS/fees): the caller supplies them in
 * `economics`, reading them from the client DB's `amzreport_FBA_FEE_PREVIEW`
 * (price, referral and FBA fee per unit) and the `UNIT_COGS` attribute of
 * `brand_config_amazon_attributes`. Without them, every economics figure (ad cost
 * per unit included) is zero with source="missing", and only the rollup carries
 * data.
 */

import { Effect, Result } from "effect";
import postgres from "postgres";
import { calcAdConversionRate, loadAds } from "../loadAds/loadAds.ts";
import {
	type AdvertisedAsinRollup,
	computeEconomics,
	type EconomicsInput,
	type PerUnitEconomics,
} from "./economics.ts";

function fail(msg: string): Result.Result<never, Error> {
	return Result.fail(new Error(msg));
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

export interface LoadEconomicsParams {
	stores: string;
	when: string;
	products?: string | undefined;
	economics?: EconomicsInput | null;
}

export interface LoadEconomicsResult {
	meta: { dateFirst: string; dateLast: string; stores: string[]; rowCount: number; hasCostInputs: boolean };
	rollup: AdvertisedAsinRollup[];
	economics: PerUnitEconomics[];
}

export function loadEconomics(
	params: LoadEconomicsParams,
	sql: postgres.Sql,
): Effect.Effect<LoadEconomicsResult, Error> {
	return Effect.gen(function* () {
		if (!params.stores) return yield* Effect.fromResult(fail("stores is required"));
		if (!params.when) return yield* Effect.fromResult(fail("when is required"));

		const ads = yield* loadAds(
			{ stores: params.stores, when: params.when, groupBy: "asin", products: params.products, derived: false },
			sql,
		);

		const rollup: AdvertisedAsinRollup[] = ads.data
			.map((r) => {
				const spend = Number(r["spend"] ?? 0);
				const clicks = Number(r["clicks"] ?? 0);
				const units = Number(r["units"] ?? 0);
				const purchases = Number(r["purchases"]);
				const revenue = Number(r["revenue"] ?? 0);
				return {
					asin: String(r["asin"] ?? ""),
					totalSpend: round2(spend),
					totalDirectOrders: purchases,
					totalDirectUnits: units,
					totalDirectRev: round2(revenue),
					totalHaloRevIn: Number(r["revenueHaloIn"]),
					totalHaloRevOut: Number(r["revenueHaloOut"]),
					totalHaloUnitsIn: Number(r["unitsHaloIn"]),
					totalHaloUnitsOut: Number(r["unitsHaloOut"]),
					avgCpc: clicks > 0 ? round2(spend / clicks) : 0,
					avgCr: round2((calcAdConversionRate({ purchases, clicks }) ?? 0) * 100),
					avgUnitsPerClickPct: clicks > 0 ? round2((units / clicks) * 100) : 0,
					avgAcos: revenue > 0 ? round2((spend / revenue) * 100) : 0,
					avgRoas: spend > 0 ? round2(revenue / spend) : 0,
				};
			})
			.sort((a, b) => b.totalSpend - a.totalSpend);

		const economics = computeEconomics(rollup, params.economics ?? null);

		return {
			meta: {
				dateFirst: ads.meta.dateFirst,
				dateLast: ads.meta.dateLast,
				stores: ads.meta.stores,
				rowCount: rollup.length,
				hasCostInputs: !!params.economics,
			},
			rollup,
			economics,
		};
	});
}
