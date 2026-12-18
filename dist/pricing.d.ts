/**
 * Parametric USD projections from Cloudflare D1 / DO SQLite Workers Paid pricing.
 *
 * These are NOT measured billing events. Free/included allowances are ignored
 * unless the caller opts into `beyondIncluded`. Never conflate with measured rows_read.
 *
 * Source: https://developers.cloudflare.com/d1/platform/pricing/
 * Workers Paid: $0.001 / million rows read beyond the included monthly allotment.
 */
/** USD per 1,000,000 billable rows read (Workers Paid, beyond included). */
export declare const USD_PER_MILLION_ROWS_READ = 0.001;
/** Workers Paid included rows read per month (parametric reference only). */
export declare const WORKERS_PAID_INCLUDED_ROWS_READ_PER_MONTH = 25000000000;
export interface EstUsdOptions {
    /**
     * When true, subtract `includedRows` (default: Workers Paid monthly include)
     * before multiplying. Default false — report marginal rate × rows as a unit cost.
     */
    beyondIncluded?: boolean;
    includedRows?: number;
}
/**
 * Parametric USD projection for a rows_read figure.
 * Label outputs as `est_usd`, never as measured spend.
 */
export declare function estUsd(rowsRead: number, options?: EstUsdOptions): number;
/** Scale a measured per-query rows_read to a hypothetical request volume. */
export declare function projectRowsAtScale(rowsPerQuery: number, queries: number): number;
//# sourceMappingURL=pricing.d.ts.map