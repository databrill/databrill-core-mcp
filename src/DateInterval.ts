/**
 * A closed interval of calendar days: both bounds inclusive, written `YYYY-MM-DD`.
 *
 * `dateFirst` and `dateLast` are the repo's names for the bounds of a day interval (the same pair the
 * `brand_config_business_attributes` and `amzreport_SEARCH_CATALOG_PERFORMANCE` tables carry). A function
 * that takes or returns such a pair should use this interface instead of inventing `from`/`through` or
 * `start`/`end` names for it.
 */
export interface DateInterval {
	/** The first day of the interval, inclusive. */
	readonly dateFirst: string;
	/** The last day of the interval, inclusive. */
	readonly dateLast: string;
}
