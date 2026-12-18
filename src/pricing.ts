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
export const USD_PER_MILLION_ROWS_READ = 0.001;

/** Workers Paid included rows read per month (parametric reference only). */
export const WORKERS_PAID_INCLUDED_ROWS_READ_PER_MONTH = 25_000_000_000;

export interface EstUsdOptions {
  /**
   * When true, subtract `includedRows` (default: Workers Paid monthly include)
   * before multiplying. Default false — report marginal rate × rows as a unit cost.
   */
  beyondIncluded?: boolean;
  includedRows?: number;
}

function finiteOrThrow(n: number, label: string): number {
  if (!Number.isFinite(n)) {
    throw new Error(`${label} must be a finite number`);
  }
  return n;
}

/**
 * Parametric USD projection for a rows_read figure.
 * Label outputs as `est_usd`, never as measured spend.
 */
export function estUsd(rowsRead: number, options: EstUsdOptions = {}): number {
  const rows = Math.max(0, finiteOrThrow(rowsRead, "rowsRead"));
  let billable = rows;
  if (options.beyondIncluded) {
    const included = finiteOrThrow(
      options.includedRows ?? WORKERS_PAID_INCLUDED_ROWS_READ_PER_MONTH,
      "includedRows",
    );
    billable = Math.max(0, rows - included);
  }
  return (billable / 1_000_000) * USD_PER_MILLION_ROWS_READ;
}

/** Scale a measured per-query rows_read to a hypothetical request volume. */
export function projectRowsAtScale(rowsPerQuery: number, queries: number): number {
  return (
    Math.max(0, finiteOrThrow(rowsPerQuery, "rowsPerQuery")) *
    Math.max(0, finiteOrThrow(queries, "queries"))
  );
}
