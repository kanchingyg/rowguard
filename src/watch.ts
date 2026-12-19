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

import { estUsd } from "./pricing.ts";

export const CLOUDFLARE_GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";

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

export type WatchFindingKind =
  | "rows_per_run"
  | "query_rows_total"
  | "database_rows_total"
  | "read_per_returned";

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
export const QUERIES_MAX_WINDOW_MS = 7 * 86_400_000;

/** Start of the statement window for a since/until pair. */
export function queriesWindowStart(since: Date, until: Date): Date {
  return new Date(Math.max(since.getTime(), until.getTime() - QUERIES_MAX_WINDOW_MS));
}

// Variable types and filter shape follow `wrangler d1 insights`, which runs the same datasets.
const queriesGql = (limit: number) => `query RowguardD1Queries($accountTag: string, $filter: ZoneWorkersRequestsFilter_InputObject) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1QueriesAdaptiveGroups(limit: ${limit}, filter: $filter, orderBy: [sum_rowsRead_DESC]) {
        count
        sum { rowsRead rowsReturned rowsWritten queryDurationMs }
        dimensions { query databaseId }
      }
    }
  }
}`;

const DATABASES_GQL = `query RowguardD1Databases($accountTag: string, $filter: ZoneWorkersRequestsFilter_InputObject) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1AnalyticsAdaptiveGroups(limit: 10000, filter: $filter, orderBy: [sum_rowsRead_DESC]) {
        sum { rowsRead rowsWritten readQueries writeQueries }
        dimensions { databaseId }
      }
    }
  }
}`;

/** Analytics are bucketed by hour: floor the start so the first, partial bucket is not dropped. */
function floorHour(d: Date): Date {
  return new Date(Math.floor(d.getTime() / 3_600_000) * 3_600_000);
}

function windowFilter(req: Pick<D1UsageRequest, "since" | "until" | "databaseId">): Record<string, unknown> {
  return {
    AND: [
      {
        datetimeHour_geq: floorHour(req.since).toISOString(),
        datetimeHour_leq: req.until.toISOString(),
        ...(req.databaseId ? { databaseId: req.databaseId } : {}),
      },
    ],
  };
}

/** GraphQL request bodies, exposed so callers can log or replay them. */
export function buildD1UsageRequests(
  req: Pick<D1UsageRequest, "accountId" | "since" | "until" | "databaseId" | "limit">,
): { queries: { query: string; variables: Record<string, unknown> }; databases: { query: string; variables: Record<string, unknown> } } {
  const limit = req.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) {
    throw new Error(`limit must be an integer from 1 to 10000 (got ${limit})`);
  }
  if (!(req.since.getTime() < req.until.getTime())) {
    throw new Error("since must be before until");
  }
  const filter = windowFilter(req);
  const queriesFilter = windowFilter({ ...req, since: queriesWindowStart(req.since, req.until) });
  return {
    queries: { query: queriesGql(limit), variables: { accountTag: req.accountId, filter: queriesFilter } },
    databases: { query: DATABASES_GQL, variables: { accountTag: req.accountId, filter } },
  };
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Rows of `dataset` in a GraphQL response; throws on GraphQL errors. */
function groups(body: unknown, dataset: string): Record<string, unknown>[] {
  const root = rec(body);
  const errors = root.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const msg = errors.map((e) => String(rec(e).message ?? "unknown error")).join("; ");
    throw new Error(`Cloudflare GraphQL error: ${msg}`);
  }
  const accounts = rec(rec(root.data).viewer).accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new Error("Cloudflare GraphQL response has no account (check the account ID and token scope)");
  }
  const rows = rec(accounts[0])[dataset];
  return Array.isArray(rows) ? rows.map(rec) : [];
}

export function parseD1QueryStats(body: unknown): D1QueryStat[] {
  return groups(body, "d1QueriesAdaptiveGroups").flatMap((row) => {
    const dims = rec(row.dimensions);
    const sum = rec(row.sum);
    const query = typeof dims.query === "string" ? dims.query : "";
    if (!query) return [];
    return [
      {
        databaseId: typeof dims.databaseId === "string" ? dims.databaseId : null,
        query,
        runs: num(row.count),
        rowsRead: num(sum.rowsRead),
        rowsReturned: num(sum.rowsReturned),
        rowsWritten: num(sum.rowsWritten),
        durationMs: num(sum.queryDurationMs),
      },
    ];
  });
}

export function parseD1DatabaseStats(body: unknown): D1DatabaseStat[] {
  return groups(body, "d1AnalyticsAdaptiveGroups").flatMap((row) => {
    const dims = rec(row.dimensions);
    const sum = rec(row.sum);
    if (typeof dims.databaseId !== "string" || !dims.databaseId) return [];
    return [
      {
        databaseId: dims.databaseId,
        rowsRead: num(sum.rowsRead),
        rowsWritten: num(sum.rowsWritten),
        readQueries: num(sum.readQueries),
        writeQueries: num(sum.writeQueries),
      },
    ];
  });
}

async function postGraphql(
  doFetch: typeof fetch,
  endpoint: string,
  apiToken: string,
  body: { query: string; variables: Record<string, unknown> },
): Promise<unknown> {
  const res = await doFetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Cloudflare GraphQL HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("Cloudflare GraphQL returned non-JSON");
  }
}

/** Pull per-statement and per-database row counts for a window. Token needs Account Analytics Read. */
export async function fetchD1Usage(req: D1UsageRequest): Promise<D1Usage> {
  if (!req.accountId) throw new Error("accountId is required");
  if (!req.apiToken) throw new Error("apiToken is required");
  const bodies = buildD1UsageRequests(req);
  const doFetch = req.fetch ?? fetch;
  const endpoint = req.endpoint ?? CLOUDFLARE_GRAPHQL_ENDPOINT;
  const [q, d] = await Promise.all([
    postGraphql(doFetch, endpoint, req.apiToken, bodies.queries),
    postGraphql(doFetch, endpoint, req.apiToken, bodies.databases),
  ]);
  const queriesSince = queriesWindowStart(req.since, req.until);
  return {
    since: req.since.toISOString(),
    until: req.until.toISOString(),
    ...(queriesSince.getTime() > req.since.getTime() ? { queriesSince: queriesSince.toISOString() } : {}),
    queries: parseD1QueryStats(q),
    databases: parseD1DatabaseStats(d),
  };
}

function short(sql: string, max = 120): string {
  const flat = sql.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function fmt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function assertLimit(name: string, v: number | undefined): void {
  if (v !== undefined && (!Number.isFinite(v) || v < 0)) {
    throw new Error(`${name} must be a non-negative finite number (got ${v})`);
  }
}

/** Pure: compare a usage snapshot with thresholds. Findings are sorted by rows read, largest first. */
export function evaluateD1Usage(usage: Pick<D1Usage, "queries" | "databases">, t: WatchThresholds): WatchFinding[] {
  assertLimit("maxRowsReadPerRun", t.maxRowsReadPerRun);
  assertLimit("maxRowsReadPerQuery", t.maxRowsReadPerQuery);
  assertLimit("maxRowsReadPerDatabase", t.maxRowsReadPerDatabase);
  assertLimit("maxReadPerReturnedRatio", t.maxReadPerReturnedRatio);
  assertLimit("ratioMinRowsRead", t.ratioMinRowsRead);
  const ratioFloor = t.ratioMinRowsRead ?? 10_000;
  const out: WatchFinding[] = [];

  for (const q of usage.queries) {
    const base = { databaseId: q.databaseId, query: q.query, rows_read: q.rowsRead, est_usd: estUsd(q.rowsRead) };
    const sql = short(q.query);
    if (t.maxRowsReadPerRun !== undefined && q.runs > 0) {
      const perRun = q.rowsRead / q.runs;
      if (perRun > t.maxRowsReadPerRun) {
        out.push({
          ...base,
          kind: "rows_per_run",
          reported: perRun,
          limit: t.maxRowsReadPerRun,
          message: `${fmt(perRun)} rows read per run (limit ${fmt(t.maxRowsReadPerRun)}, ${fmt(q.runs)} runs): ${sql}`,
        });
      }
    }
    if (t.maxRowsReadPerQuery !== undefined && q.rowsRead > t.maxRowsReadPerQuery) {
      out.push({
        ...base,
        kind: "query_rows_total",
        reported: q.rowsRead,
        limit: t.maxRowsReadPerQuery,
        message: `${fmt(q.rowsRead)} rows read in window (limit ${fmt(t.maxRowsReadPerQuery)}): ${sql}`,
      });
    }
    if (t.maxReadPerReturnedRatio !== undefined && q.rowsRead >= ratioFloor) {
      // Nothing returned counts as one row so a scan that finds nothing still has a ratio.
      const ratio = q.rowsRead / Math.max(1, q.rowsReturned);
      if (ratio > t.maxReadPerReturnedRatio) {
        out.push({
          ...base,
          kind: "read_per_returned",
          reported: ratio,
          limit: t.maxReadPerReturnedRatio,
          message: `reads ${fmt(ratio)} rows per row returned (limit ${fmt(t.maxReadPerReturnedRatio)}): ${sql}`,
        });
      }
    }
  }

  if (t.maxRowsReadPerDatabase !== undefined) {
    for (const d of usage.databases) {
      if (d.rowsRead > t.maxRowsReadPerDatabase) {
        out.push({
          kind: "database_rows_total",
          databaseId: d.databaseId,
          reported: d.rowsRead,
          limit: t.maxRowsReadPerDatabase,
          rows_read: d.rowsRead,
          est_usd: estUsd(d.rowsRead),
          message: `database ${d.databaseId}: ${fmt(d.rowsRead)} rows read in window (limit ${fmt(t.maxRowsReadPerDatabase)})`,
        });
      }
    }
  }

  return out.sort((a, b) => b.rows_read - a.rows_read);
}

/** Plain-text alert (Slack/Discord-friendly). */
export function formatWatchAlert(
  usage: Pick<D1Usage, "since" | "until" | "queriesSince">,
  findings: WatchFinding[],
): string {
  const clamp = usage.queriesSince ? ` Statements cover ${usage.queriesSince} → ${usage.until} (Cloudflare's 7-day limit).` : "";
  if (findings.length === 0) return `rowguard watch: no D1 thresholds crossed (${usage.since} → ${usage.until}).${clamp}`;
  const lines = [
    `rowguard watch: ${findings.length} D1 threshold(s) crossed (${usage.since} → ${usage.until}).${clamp}`,
    "Row counts reported by Cloudflare analytics; est_usd is parametric ($0.001 / 1M rows read), not billing.",
  ];
  for (const f of findings) {
    lines.push(`- [${f.kind}] ${f.message} (est_usd $${f.est_usd.toFixed(4)})`);
  }
  return lines.join("\n");
}

/**
 * POST `{ text, content, findings }` to a webhook. `text` suits Slack, `content` Discord;
 * other receivers get the structured findings. Only https URLs are accepted.
 */
export function parseWebhookUrl(webhookUrl: string): URL {
  let url: URL;
  try {
    url = new URL(webhookUrl);
  } catch {
    throw new Error("webhook URL is not a valid URL");
  }
  if (url.protocol !== "https:") throw new Error("webhook URL must use https");
  return url;
}

export async function sendWatchAlert(
  webhookUrl: string,
  usage: Pick<D1Usage, "since" | "until" | "queriesSince">,
  findings: WatchFinding[],
  doFetch: typeof fetch = fetch,
): Promise<void> {
  const url = parseWebhookUrl(webhookUrl);
  const text = formatWatchAlert(usage, findings);
  const res = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, content: text.slice(0, 2000), since: usage.since, until: usage.until, findings }),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`webhook HTTP ${res.status}`);
  }
}

/** Parse a look-back like `6h` or `7d` into ms. Analytics are grouped by hour and kept 31 days. */
export function parseWindow(raw: string): number {
  const m = /^(\d+)(h|d)$/.exec(raw.trim());
  if (!m) throw new Error(`window must look like 6h or 7d (got ${raw})`);
  const ms = Number(m[1]) * (m[2] === "h" ? 3_600_000 : 86_400_000);
  if (ms < 3_600_000 || ms > 31 * 86_400_000) throw new Error(`window must be between 1h and 31d (got ${raw})`);
  return ms;
}
