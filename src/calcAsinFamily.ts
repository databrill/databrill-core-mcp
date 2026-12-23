/** The product family an ASIN belongs to in one country, from its `brand_config_amazon_asin` row. */

import { Option, Schema } from "effect";

const CountryOverridesSchema = Schema.Record(Schema.String, Schema.Unknown);

/**
 * What a per-country override column holds for `country`.
 *
 * @param overrides - The column's value, an object keyed by uppercase country code, or anything else for none
 * @param country - Uppercase country code
 * @returns The override, or null when the country has none or an empty one
 */
export function calcCountryOverride(overrides: unknown, country: string): string | null {
	const decoded = Schema.decodeUnknownOption(CountryOverridesSchema)(overrides);
	const override = Option.isSome(decoded) ? decoded.value[country] : undefined;
	return typeof override === "string" && override !== "" ? override : null;
}

/**
 * The family of a configuration row in `country`: its `locationToFamily` override there, otherwise its default
 * `family`, otherwise none.
 *
 * @param row - The ASIN's configuration
 * @param country - Uppercase country code
 * @returns The family, or null when the ASIN has none
 */
export function calcAsinFamily(
	row: { readonly family?: string | null; readonly locationToFamily?: unknown },
	country: string,
): string | null {
	return calcCountryOverride(row.locationToFamily, country) ?? (row.family || null);
}
