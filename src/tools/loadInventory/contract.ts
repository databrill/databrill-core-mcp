import { Effect } from "effect";
import type { Sql } from "postgres";
import { stringArgument } from "../../toolParams.ts";
import { loadInventory } from "./load.ts";

const inputSchema = {
	type: "object",
	properties: {
		stores: {
			type: "string",
			description: "Country, region (na, eu, fe), marketplaceId, '*', or {merchantId}-{scope}; comma-separated.",
		},
		products: {
			type: "string",
			description:
				"Optional comma-separated child or parent ASINs, family names, FNSKUs or seller SKUs, matched exactly. " +
				"An FNSKU or seller SKU selects its whole ASIN. Tokens that match nothing are listed in " +
				"meta.unmatchedProducts.",
		},
		velocityDays: {
			type: "integer",
			minimum: 1,
			maximum: 28,
			default: 7,
			description: "Days of sales that units per day is averaged over, and that ad spend covers.",
		},
		limit: {
			type: "integer",
			minimum: 1,
			maximum: 1000,
			default: 250,
			description: "Maximum rows in each of data, asins and families.",
		},
	},
	required: ["stores"],
	additionalProperties: false,
} as const;

export const loadInventoryTool = {
	name: "loadInventory",
	description:
		"Current Amazon stock and how long it lasts, as facts without advice. data has one stock row per merchant, " +
		"marketplace and FNSKU: fulfillable, inbound (working, shipped, receiving), reserved, unfulfillable and future " +
		"supply. asins has one row per ASIN: available stock (FBA plus merchant-fulfilled), units sold, velocity, " +
		"runway with and without inbound, and ad spend over the same days. families totals each product family and " +
		"counts the ASINs out of stock that the total would hide. Products with no recent sales are included and say " +
		"noRecentSales. null means unknown, never zero. meta.stores gives per store the days units came from and how " +
		"recent each source is, and meta.missingTables names tables that are absent. In each collection, rows that " +
		"sell or spend come first, shortest runway first, at most limit rows; in data, stock with no ASIN precedes " +
		"them all. meta.isTruncated is true when more matched. Never add stock across marketplaces: Amazon reports a shared FBA pool on each one.",
	inputSchema,
	run: (args: Record<string, unknown>, sql: Sql) =>
		Effect.flatMap(Effect.fromResult(stringArgument(args["stores"], "stores")), (stores) =>
			loadInventory(
				{
					stores,
					products: typeof args["products"] === "string" ? args["products"] : undefined,
					velocityDays: typeof args["velocityDays"] === "number" ? args["velocityDays"] : undefined,
					limit: typeof args["limit"] === "number" ? args["limit"] : undefined,
				},
				sql,
			),
		),
};
