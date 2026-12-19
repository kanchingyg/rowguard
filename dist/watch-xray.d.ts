/**
 * Close the loop from a `watch` alert to a fix: X-ray each flagged statement
 * against a local copy of the database and propose an index.
 *
 * Cloudflare does not capture bound parameters, so placeholders are bound to
 * NULL. The plan (SCAN vs SEARCH) is real for that SQL on that schema;
 * `rows_read` is measured on the local copy, not the production database, and
 * the index is a candidate: verify it with `rowguard xray` and real values.
 */
import { type IndexCandidate } from "./index-synth.ts";
import type { SqliteDatabase } from "./sqlite.ts";
import type { WatchFinding } from "./watch.ts";
import { type XrayResult } from "./xray.ts";
export interface WatchXray {
    query: string;
    xray?: XrayResult;
    /** First synthesized candidate, unverified. */
    index?: IndexCandidate;
    /** Why this statement was not X-rayed (not a SELECT, missing table, …). */
    skipped?: string;
}
/** Parameters a statement expects: bare `?` count, or the highest `?N`. */
export declare function placeholderCount(sql: string): number;
/**
 * Bindings for `sql`: NULL, except LIMIT/OFFSET placeholders, which SQLite
 * rejects as NULL ("datatype mismatch"). LIMIT -1 is unbounded; a negative
 * OFFSET counts as 0.
 */
export declare function watchParams(sql: string): (number | null)[];
/** X-ray the distinct statements behind `findings`, in finding order. */
export declare function xrayWatchFindings(db: SqliteDatabase, findings: readonly WatchFinding[]): WatchXray[];
export declare function formatWatchXray(items: readonly WatchXray[]): string;
//# sourceMappingURL=watch-xray.d.ts.map