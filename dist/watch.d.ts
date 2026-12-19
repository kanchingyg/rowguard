/**
 * D1 analytics watch: read Cloudflare's own per-query and per-database row
 * counts from the GraphQL Analytics API and flag what crosses a threshold.
 *
 * Scope, honestly:
 * - Numbers here are **reported by Cloudflare analytics**, not measured locally
 *   (that is `xray`) and not parametric (that is `est_usd`). Per-query figures
 *   come from `d1QueriesAdaptiveGroups`, which Cloudflare estimates from
 *   sampled statements; per-database totals come from `d1AnalyticsAdaptiveGroups`,
 *   the dataset D1 billing uses.
 * - This is reactive: analytics land minutes after the reads happened. It finds
 *   the queries and databases behind a bill across every isolate and Worker;
 *   the in-request breaker is what stops one request in time.
 *
 * Only `fetch` is used, so this runs from the CLI and from a Worker cron alike.
 */
export declare const CLOUDFLARE_GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
/** One SQL statement shape (bound parameters are not captured by Cloudflare). */
export interface D1QueryStat {
    databaseId: string | null;
    query: string;
    /** Executions in the window. */
    runs: number;
    rowsRead: number;
    rowsReturned: number;
    rowsWritten: number;
    durationMs: number;
}
export interface D1DatabaseStat {
    databaseId: string;
    rowsRead: number;
    rowsWritten: number;
    readQueries: number;
    writeQueries: number;
}
export interface D1Usage {
    since: string;
    until: string;
    /** Start of the statement window: later than `since` when the window is over 7 days. */
    queriesSince?: string;
    queries: D1QueryStat[];
    databases: D1DatabaseStat[];
}
export interface D1UsageRequest {
    accountId: string;
    apiToken: string;
    since: Date;
    until: Date;
    /** Limit both datasets to one database. */
    databaseId?: string | undefined;
    /** Top N statements by rows read. Default 50. */
    limit?: number;
    fetch?: typeof fetch;
    endpoint?: string;
}
/** Every threshold is optional; an unset one never fires. */
export interface WatchThresholds {
    /** Average rows read by one execution of a statement (catches full scans). */
    maxRowsReadPerRun?: number | undefined;
    /** Rows read by one statement across the window. */
    maxRowsReadPerQuery?: number | undefined;
    /** Rows read by one database across the window. */
    maxRowsReadPerDatabase?: number | undefined;
    /** Rows read per row returned (catches missing indexes on filtered reads). */
    maxReadPerReturnedRatio?: number | undefined;
    /** The ratio check skips statements that read fewer rows than this. Default 10,000. */
    ratioMinRowsRead?: number | undefined;
}
export type WatchFindingKind = "rows_per_run" | "query_rows_total" | "database_rows_total" | "read_per_returned";
export interface WatchFinding {
    kind: WatchFindingKind;
    databaseId: string | null;
    /** Present for statement-level findings. */
    query?: string;
    /** Value reported by Cloudflare analytics for this window. */
    reported: number;
    limit: number;
    /** Rows read behind the finding, in the window. */
    rows_read: number;
    /** Parametric: rows_read × $0.001 / 1M. Not measured billing. */
    est_usd: number;
    message: string;
}
/**
 * Cloudflare documents a 7-day maximum window for per-statement insights
 * (`d1QueriesAdaptiveGroups`) and 31 days for per-database totals.
 * shortcut: we clamp statements to the last 7 days rather than splitting into several calls.
 */
export declare const QUERIES_MAX_WINDOW_MS: number;
/** Start of the statement window for a since/until pair. */
export declare function queriesWindowStart(since: Date, until: Date): Date;
/** GraphQL request bodies, exposed so callers can log or replay them. */
export declare function buildD1UsageRequests(req: Pick<D1UsageRequest, "accountId" | "since" | "until" | "databaseId" | "limit">): {
    queries: {
        query: string;
        variables: Record<string, unknown>;
    };
    databases: {
        query: string;
        variables: Record<string, unknown>;
    };
};
export declare function parseD1QueryStats(body: unknown): D1QueryStat[];
export declare function parseD1DatabaseStats(body: unknown): D1DatabaseStat[];
/** Pull per-statement and per-database row counts for a window. Token needs Account Analytics Read. */
export declare function fetchD1Usage(req: D1UsageRequest): Promise<D1Usage>;
/** Pure: compare a usage snapshot with thresholds. Findings are sorted by rows read, largest first. */
export declare function evaluateD1Usage(usage: Pick<D1Usage, "queries" | "databases">, t: WatchThresholds): WatchFinding[];
/** Plain-text alert (Slack/Discord-friendly). */
export declare function formatWatchAlert(usage: Pick<D1Usage, "since" | "until" | "queriesSince">, findings: WatchFinding[]): string;
/**
 * POST `{ text, content, findings }` to a webhook. `text` suits Slack, `content` Discord;
 * other receivers get the structured findings. Only https URLs are accepted.
 */
export declare function parseWebhookUrl(webhookUrl: string): URL;
export declare function sendWatchAlert(webhookUrl: string, usage: Pick<D1Usage, "since" | "until" | "queriesSince">, findings: WatchFinding[], doFetch?: typeof fetch): Promise<void>;
/** Parse a look-back like `6h` or `7d` into ms. Analytics are grouped by hour and kept 31 days. */
export declare function parseWindow(raw: string): number;
//# sourceMappingURL=watch.d.ts.map