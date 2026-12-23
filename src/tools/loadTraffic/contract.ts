/**
 * loadTraffic — MCP tool contract (the dbl-metrics-traffic / Sales & Traffic loader).
 */

import { stringArgument } from "../../toolParams.ts";
import { Effect, Result } from "effect";
import type { Sql } from "postgres";
import { loadTraffic } from "./load.ts";
import { type LoadTrafficParams, VALID_TRAFFIC_GROUP_BY, VALID_TRAFFIC_TIME_UNITS } from "./types.ts";

const inputSchema = {
	type: "object",
	properties: {
		stores: {
			type: "string",
			description:
				"Comma-separated stores: country code (US, DE), region (na, eu, fe), marketplaceId, '*', or '{merchantId}-{scope}'. Required.",
		},
		when: {
			type: "string",
			description:
				"ISO 8601 interval or duration: '2026-04-13/2026-04-19', 'P7D', 'P4W/2026-04-19'. Both ends " +
				"are inclusive. A bare duration ends at the latest day that every requested store with recent Sales & " +
				"Traffic data has reported in full (at least half its usual row count). Required.",
		},
		groupBy: {
			type: "string",
			enum: [...VALID_TRAFFIC_GROUP_BY],
			description: "asin (default) or family.",
		},
		timeUnit: {
			type: "string",
			enum: [...VALID_TRAFFIC_TIME_UNITS],
			description: "Bucket size: WEEK (default), DAY, or MONTH.",
		},
		products: {
			type: "string",
			description:
				"Optional filter: comma-separated family names, parent ASINs (expanded within each marketplace), or child ASINs. " +
				"A family name that maps to no ASIN is dropped without an error; the call fails only when no token " +
				"resolves to any ASIN.",
		},
	},
	required: ["stores", "when"],
	additionalProperties: false,
} as const;

function parseParams(args: Record<string, unknown>): Result.Result<LoadTrafficParams, Error> {
	return Result.gen(function* () {
		return {
			stores: yield* stringArgument(args["stores"], "stores"),
			when: yield* stringArgument(args["when"], "when"),
			groupBy: typeof args["groupBy"] === "string" ? args["groupBy"] : undefined,
			timeUnit: typeof args["timeUnit"] === "string" ? args["timeUnit"] : undefined,
			products: typeof args["products"] === "string" ? args["products"] : undefined,
		};
	});
}

export const loadTrafficTool = {
	name: "loadTraffic",
	description:
		"Fetch Amazon Sales & Traffic metrics per ASIN (or family) over a time window: sessions, units ordered, " +
		"ordered-product sales, and conversion rate cr (units/sessions, in percent). One row per ASIN or family, " +
		"marketplace and period; rows from different marketplaces are never summed, and sales is in that " +
		"marketplace's currency. period is the day for DAY and the last day of the bucket for WEEK (Monday to " +
		"Sunday) and MONTH. Page views and buy-box percentage are not returned. Reads the client DB " +
		"(amzreport_SALES_AND_TRAFFIC__skuByDay).",
	inputSchema,
	run: (args: Record<string, unknown>, sql: Sql) =>
		Effect.flatMap(Effect.fromResult(parseParams(args)), (params) => loadTraffic(params, sql)),
};
