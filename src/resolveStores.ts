import { Array, Effect } from "effect";
import { type CanonicalQueryRunner, createCanonicalQueryBuilder } from "@jsr/databrill__core-pg-kysely/canonical";
import {
	AMAZON_REGIONS,
	type AmazonMarketplaceInfo,
	canonicalCountryCode,
	countryCodeToMarketplaceInfo,
	marketplaceIdToMarketplaceInfo,
} from "./amazonConstants.ts";
import { runCompiled } from "./runCompiled.ts";
import { makeCompositeKey } from "./makeCompositeKey.ts";

export interface ResolvedStore {
	readonly merchantId: string;
	readonly merchantName: string; // seller account name from amazon_store
	readonly marketplaceId: string;
	readonly countryCode: string;
	readonly currency: string;
	readonly storeName: string; // marketplace storefront label, e.g. "Amazon.de"
}

/**
 * The `stores` text names no usable store. A caller that resolves stores inside a
 * transaction reports this message, and redacts every other failure.
 */
export class StoreSpecError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StoreSpecError";
	}
}

// Resolve a bare scope token (no merchant qualifier) to marketplace infos.
// Supports '*', region keys (na/eu/fe), country codes, and marketplace IDs.
// Returns [] if the token isn't recognized as a scope.
function resolveScope(raw: string): AmazonMarketplaceInfo[] {
	const t = raw.trim();
	if (!t) {
		return [];
	}
	if (t === "*") {
		return Object.values(marketplaceIdToMarketplaceInfo);
	}
	const up = canonicalCountryCode(t);
	const region = AMAZON_REGIONS.find((region) => region === up);
	if (region !== undefined) {
		return Object.values(marketplaceIdToMarketplaceInfo).filter((info) => info.region === region);
	}
	const byCc = countryCodeToMarketplaceInfo[up];
	if (byCc) {
		return [byCc];
	}
	// Marketplace IDs are case-sensitive; don't uppercase.
	const byId = marketplaceIdToMarketplaceInfo[t];
	if (byId) {
		return [byId];
	}
	return [];
}

/**
 * Resolve a --stores spec to concrete (merchant, marketplace) stores.
 *
 * Each comma-separated token is either a bare scope ('de', 'eu', '*', a
 * marketplace ID) — which expands to every merchant selling in that
 * marketplace — or a merchant-qualified '{merchantId}-{scope}' token that
 * restricts to a single merchant. Merchant <-> marketplace membership is read
 * from amazon_store (the static marketplace constants supply currency and the
 * storefront label). Merchant IDs contain no '-', so splitting on the first
 * '-' is unambiguous.
 */
export function resolveStores(
	spec: string,
	sql: CanonicalQueryRunner,
): Effect.Effect<Array.NonEmptyReadonlyArray<ResolvedStore>, Error> {
	return Effect.gen(function* () {
		const db = createCanonicalQueryBuilder();
		const rows = yield* runCompiled(
			sql,
			() =>
				db
					.selectFrom("amazon_store")
					.select(["merchantId", "marketplaceId", "storeName"])
					// Each boolean predicate binds a parameter and keeps this query off
					// postgres.js's SIMPLE protocol.
					.where("isReal", "=", true)
					.where("isActive", "=", true)
					.compile(),
		);

		// marketplaceId -> merchants selling there; plus merchantId -> name lookup
		const merchantsByMarketplace = new Map<string, { merchantId: string; merchantName: string }[]>();
		const merchantNameById = new Map<string, string>();
		for (const r of rows) {
			merchantNameById.set(r.merchantId, r.storeName);
			const merchants = merchantsByMarketplace.get(r.marketplaceId) ?? [];
			merchants.push({ merchantId: r.merchantId, merchantName: r.storeName });
			merchantsByMarketplace.set(r.marketplaceId, merchants);
		}

		const seen = new Set<string>();
		const result: ResolvedStore[] = [];

		const pushStore = (merchantId: string, merchantName: string, info: AmazonMarketplaceInfo) => {
			const key = makeCompositeKey(merchantId, info.marketplaceId);
			if (seen.has(key)) {
				return;
			}
			seen.add(key);
			result.push({
				merchantId,
				merchantName,
				marketplaceId: info.marketplaceId,
				countryCode: info.countryCode,
				currency: info.defaultCurrencyCode,
				storeName: `Amazon.${info.domainName.replace("www.amazon.", "")}`,
			});
		};

		const tokens = spec.split(",").map((s) => s.trim()).filter(Boolean);
		for (const token of tokens) {
			const dashIdx = token.indexOf("-");
			if (dashIdx > 0) {
				// {merchantId}-{scope}
				const merchantId = token.slice(0, dashIdx);
				const scope = token.slice(dashIdx + 1);
				const merchantName = merchantNameById.get(merchantId);
				if (merchantName === undefined) {
					return yield* Effect.fail(
						new StoreSpecError(
							`Unknown merchant '${merchantId}' in store token '${token}'. Known merchants come from amazon_store.`,
						),
					);
				}
				const infos = resolveScope(scope);
				if (infos.length === 0) {
					return yield* Effect.fail(
						new StoreSpecError(
							`Unknown store scope '${scope}' in token '${token}'. Valid: country codes, regions (na,eu,fe), marketplace IDs, or *.`,
						),
					);
				}
				for (const info of infos) {
					const ms = merchantsByMarketplace.get(info.marketplaceId) ?? [];
					if (ms.some((m) => m.merchantId === merchantId)) {
						pushStore(merchantId, merchantName, info);
					}
				}
			} else {
				// Bare scope -> every merchant selling in the resolved marketplace(s)
				const infos = resolveScope(token);
				if (infos.length === 0) {
					return yield* Effect.fail(
						new StoreSpecError(
							`Unknown store '${token}'. Valid: country codes, regions (na,eu,fe), marketplace IDs, '*', or '{merchantId}-{scope}'.`,
						),
					);
				}
				for (const info of infos) {
					const ms = merchantsByMarketplace.get(info.marketplaceId) ?? [];
					for (const m of ms) pushStore(m.merchantId, m.merchantName, info);
				}
			}
		}

		if (!Array.isArrayNonEmpty(result)) {
			return yield* Effect.fail(
				new StoreSpecError("No stores resolved (no active merchant sells in the requested marketplace[s])"),
			);
		}
		return result;
	});
}
