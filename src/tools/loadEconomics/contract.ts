/**
 * loadEconomics — MCP tool contract (profitability / dbl-ask-profitability).
 */

import { stringArgument } from "../../toolParams.ts";
import { Effect, Result, Schema } from "effect";
import type { Sql } from "postgres";
import { loadEconomics, type LoadEconomicsParams } from "./load.ts";
import { EconomicsInputSchema } from "./economics.ts";

const inputSchema = {
	type: "object",
	properties: {
		stores: {
			type: "string",
			description:
				"Comma-separated stores: country code, region, marketplaceId, '*', or '{merchantId}-{scope}'. Required.",
		},
		when: {
			type: "string",
			description:
				"ISO 8601 interval or duration. Both ends are inclusive. A bare duration ends at the latest " +
				"date with advertising data in the database. Required.",
		},
		products: {
			type: "string",
			description:
				"Optional filter: family names, parent ASINs (auto-expanded), or child ASINs. A family name " +
				"that maps to no ASIN is dropped without an error; the call fails only when no token resolves to " +
				"any ASIN.",
		},
		economics: {
			type: "object",
			description:
				"Optional cost inputs, which the tool does not read itself: { perAsin: { [asin]: { price, cogs, " +
				"fbaPickPack, referralPct, storage } }, familyDefault? }. Money values are per unit, in the currency " +
				"of the ad revenue. referralPct is a fraction (0.15 means 15%) and defaults to 0.15. familyDefault, " +
				"when given, applies to every advertised ASIN without a perAsin entry (source=default). An ASIN with " +
				"neither gets zero costs and source=missing, and its net-per-ad-unit figures are then only the " +
				"negative of its ad cost per unit, not a profit estimate.",
		},
	},
	required: ["stores", "when"],
	additionalProperties: false,
} as const;

function parseParams(args: Record<string, unknown>): Result.Result<LoadEconomicsParams, Error> {
	return Result.gen(function* () {
		return {
			stores: yield* stringArgument(args["stores"], "stores"),
			when: yield* stringArgument(args["when"], "when"),
			products: typeof args["products"] === "string" ? args["products"] : undefined,
			economics:
				args["economics"] === undefined || args["economics"] === null
					? null
					: yield* Schema.decodeUnknownResult(EconomicsInputSchema)(args["economics"]).pipe(
							Result.mapError((cause) => new Error(`Invalid economics: ${cause.message}`)),
						),
		};
	});
}

export const loadEconomicsTool = {
	name: "loadEconomics",
	description:
		"Per-advertised-ASIN ad profitability over a window. Returns two arrays. `rollup` is the ad data from the " +
		"client DB grouped by ASIN (as loadAds with groupBy asin): totalSpend, totalDirectOrders (purchases), " +
		"totalDirectUnits (units sold), totalDirectRev, totalHaloRevIn and totalHaloUnitsIn (received " +
		"from other ASINs' ads), totalHaloRevOut and totalHaloUnitsOut (credited to this ASIN's ads for other " +
		"ASINs' sales), avgCpc (currency), avgCr (orders / clicks, percent), avgUnitsPerClickPct " +
		"(units / clicks, percent), avgAcos (percent) and avgRoas (revenue / spend). " +
		"`economics` applies the cost inputs passed in `economics`: net before ads, net margin, ad cost per unit, " +
		"and net profit per unit without and with halo (per direct ad-attributed unit), where halo-out revenue " +
		"is valued at the advertised ASIN's own net margin. The tool reads no cost inputs itself; pass them in " +
		"`economics`. The client DB holds them: the " +
		"price and Amazon's fee estimates per SKU and ASIN in amzreport_FBA_FEE_PREVIEW (your_price, " +
		"estimated_referral_fee_per_unit, expected_fulfillment_fee_per_unit) and the configured unit cost as the " +
		"UNIT_COGS attribute in brand_config_amazon_attributes. Pass referralPct as " +
		"estimated_referral_fee_per_unit / the price passed. In a VAT marketplace (UK, EU) your_price includes VAT, " +
		"which the tool does not take out, so pass the price net of VAT. Without `economics` every figure in the " +
		"`economics` array is zero with source=missing, ad cost per unit included; compute that one as " +
		"totalSpend / totalDirectUnits from `rollup` when units are positive (otherwise zero).",
	inputSchema,
	run: (args: Record<string, unknown>, sql: Sql) =>
		Effect.flatMap(Effect.fromResult(parseParams(args)), (params) => loadEconomics(params, sql)),
};
