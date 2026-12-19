// src/pricing.ts
var USD_PER_MILLION_ROWS_READ = 0.001;
var WORKERS_PAID_INCLUDED_ROWS_READ_PER_MONTH = 25000000000;
function finiteOrThrow(n, label) {
  if (!Number.isFinite(n)) {
    throw new Error(`${label} must be a finite number`);
  }
  return n;
}
function estUsd(rowsRead, options = {}) {
  const rows = Math.max(0, finiteOrThrow(rowsRead, "rowsRead"));
  let billable = rows;
  if (options.beyondIncluded) {
    const included = finiteOrThrow(options.includedRows ?? WORKERS_PAID_INCLUDED_ROWS_READ_PER_MONTH, "includedRows");
    billable = Math.max(0, rows - included);
  }
  return billable / 1e6 * USD_PER_MILLION_ROWS_READ;
}

// src/watch.ts
var CLOUDFLARE_GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
var QUERIES_MAX_WINDOW_MS = 7 * 86400000;
function queriesWindowStart(since, until) {
  return new Date(Math.max(since.getTime(), until.getTime() - QUERIES_MAX_WINDOW_MS));
}
var queriesGql = (limit) => `query RowguardD1Queries($accountTag: string, $filter: ZoneWorkersRequestsFilter_InputObject) {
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
var DATABASES_GQL = `query RowguardD1Databases($accountTag: string, $filter: ZoneWorkersRequestsFilter_InputObject) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1AnalyticsAdaptiveGroups(limit: 10000, filter: $filter, orderBy: [sum_rowsRead_DESC]) {
        sum { rowsRead rowsWritten readQueries writeQueries }
        dimensions { databaseId }
      }
    }
  }
}`;
function floorHour(d) {
  return new Date(Math.floor(d.getTime() / 3600000) * 3600000);
}
function windowFilter(req) {
  return {
    AND: [
      {
        datetimeHour_geq: floorHour(req.since).toISOString(),
        datetimeHour_leq: req.until.toISOString(),
        ...req.databaseId ? { databaseId: req.databaseId } : {}
      }
    ]
  };
}
function buildD1UsageRequests(req) {
  const limit = req.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1e4) {
    throw new Error(`limit must be an integer from 1 to 10000 (got ${limit})`);
  }
  if (!(req.since.getTime() < req.until.getTime())) {
    throw new Error("since must be before until");
  }
  const filter = windowFilter(req);
  const queriesFilter = windowFilter({ ...req, since: queriesWindowStart(req.since, req.until) });
  return {
    queries: { query: queriesGql(limit), variables: { accountTag: req.accountId, filter: queriesFilter } },
    databases: { query: DATABASES_GQL, variables: { accountTag: req.accountId, filter } }
  };
}
function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
function rec(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
}
function groups(body, dataset) {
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
function parseD1QueryStats(body) {
  return groups(body, "d1QueriesAdaptiveGroups").flatMap((row) => {
    const dims = rec(row.dimensions);
    const sum = rec(row.sum);
    const query = typeof dims.query === "string" ? dims.query : "";
    if (!query)
      return [];
    return [
      {
        databaseId: typeof dims.databaseId === "string" ? dims.databaseId : null,
        query,
        runs: num(row.count),
        rowsRead: num(sum.rowsRead),
        rowsReturned: num(sum.rowsReturned),
        rowsWritten: num(sum.rowsWritten),
        durationMs: num(sum.queryDurationMs)
      }
    ];
  });
}
function parseD1DatabaseStats(body) {
  return groups(body, "d1AnalyticsAdaptiveGroups").flatMap((row) => {
    const dims = rec(row.dimensions);
    const sum = rec(row.sum);
    if (typeof dims.databaseId !== "string" || !dims.databaseId)
      return [];
    return [
      {
        databaseId: dims.databaseId,
        rowsRead: num(sum.rowsRead),
        rowsWritten: num(sum.rowsWritten),
        readQueries: num(sum.readQueries),
        writeQueries: num(sum.writeQueries)
      }
    ];
  });
}
async function postGraphql(doFetch, endpoint, apiToken, body) {
  const res = await doFetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Cloudflare GraphQL HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Cloudflare GraphQL returned non-JSON");
  }
}
async function fetchD1Usage(req) {
  if (!req.accountId)
    throw new Error("accountId is required");
  if (!req.apiToken)
    throw new Error("apiToken is required");
  const bodies = buildD1UsageRequests(req);
  const doFetch = req.fetch ?? fetch;
  const endpoint = req.endpoint ?? CLOUDFLARE_GRAPHQL_ENDPOINT;
  const [q, d] = await Promise.all([
    postGraphql(doFetch, endpoint, req.apiToken, bodies.queries),
    postGraphql(doFetch, endpoint, req.apiToken, bodies.databases)
  ]);
  const queriesSince = queriesWindowStart(req.since, req.until);
  return {
    since: req.since.toISOString(),
    until: req.until.toISOString(),
    ...queriesSince.getTime() > req.since.getTime() ? { queriesSince: queriesSince.toISOString() } : {},
    queries: parseD1QueryStats(q),
    databases: parseD1DatabaseStats(d)
  };
}
function short(sql, max = 120) {
  const flat = sql.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
function fmt(n) {
  return Math.round(n).toLocaleString("en-US");
}
function assertLimit(name, v) {
  if (v !== undefined && (!Number.isFinite(v) || v < 0)) {
    throw new Error(`${name} must be a non-negative finite number (got ${v})`);
  }
}
function evaluateD1Usage(usage, t) {
  assertLimit("maxRowsReadPerRun", t.maxRowsReadPerRun);
  assertLimit("maxRowsReadPerQuery", t.maxRowsReadPerQuery);
  assertLimit("maxRowsReadPerDatabase", t.maxRowsReadPerDatabase);
  assertLimit("maxReadPerReturnedRatio", t.maxReadPerReturnedRatio);
  assertLimit("ratioMinRowsRead", t.ratioMinRowsRead);
  const ratioFloor = t.ratioMinRowsRead ?? 1e4;
  const out = [];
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
          message: `${fmt(perRun)} rows read per run (limit ${fmt(t.maxRowsReadPerRun)}, ${fmt(q.runs)} runs): ${sql}`
        });
      }
    }
    if (t.maxRowsReadPerQuery !== undefined && q.rowsRead > t.maxRowsReadPerQuery) {
      out.push({
        ...base,
        kind: "query_rows_total",
        reported: q.rowsRead,
        limit: t.maxRowsReadPerQuery,
        message: `${fmt(q.rowsRead)} rows read in window (limit ${fmt(t.maxRowsReadPerQuery)}): ${sql}`
      });
    }
    if (t.maxReadPerReturnedRatio !== undefined && q.rowsRead >= ratioFloor) {
      const ratio = q.rowsRead / Math.max(1, q.rowsReturned);
      if (ratio > t.maxReadPerReturnedRatio) {
        out.push({
          ...base,
          kind: "read_per_returned",
          reported: ratio,
          limit: t.maxReadPerReturnedRatio,
          message: `reads ${fmt(ratio)} rows per row returned (limit ${fmt(t.maxReadPerReturnedRatio)}): ${sql}`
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
          message: `database ${d.databaseId}: ${fmt(d.rowsRead)} rows read in window (limit ${fmt(t.maxRowsReadPerDatabase)})`
        });
      }
    }
  }
  return out.sort((a, b) => b.rows_read - a.rows_read);
}
function formatWatchAlert(usage, findings) {
  const clamp = usage.queriesSince ? ` Statements cover ${usage.queriesSince} → ${usage.until} (Cloudflare's 7-day limit).` : "";
  if (findings.length === 0)
    return `rowguard watch: no D1 thresholds crossed (${usage.since} → ${usage.until}).${clamp}`;
  const lines = [
    `rowguard watch: ${findings.length} D1 threshold(s) crossed (${usage.since} → ${usage.until}).${clamp}`,
    "Row counts reported by Cloudflare analytics; est_usd is parametric ($0.001 / 1M rows read), not billing."
  ];
  for (const f of findings) {
    lines.push(`- [${f.kind}] ${f.message} (est_usd $${f.est_usd.toFixed(4)})`);
  }
  return lines.join(`
`);
}
function parseWebhookUrl(webhookUrl) {
  let url;
  try {
    url = new URL(webhookUrl);
  } catch {
    throw new Error("webhook URL is not a valid URL");
  }
  if (url.protocol !== "https:")
    throw new Error("webhook URL must use https");
  return url;
}
async function sendWatchAlert(webhookUrl, usage, findings, doFetch = fetch) {
  const url = parseWebhookUrl(webhookUrl);
  const text = formatWatchAlert(usage, findings);
  const res = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, content: text.slice(0, 2000), since: usage.since, until: usage.until, findings })
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`webhook HTTP ${res.status}`);
  }
}
function parseWindow(raw) {
  const m = /^(\d+)(h|d)$/.exec(raw.trim());
  if (!m)
    throw new Error(`window must look like 6h or 7d (got ${raw})`);
  const ms = Number(m[1]) * (m[2] === "h" ? 3600000 : 86400000);
  if (ms < 3600000 || ms > 31 * 86400000)
    throw new Error(`window must be between 1h and 31d (got ${raw})`);
  return ms;
}
export {
  CLOUDFLARE_GRAPHQL_ENDPOINT,
  QUERIES_MAX_WINDOW_MS,
  buildD1UsageRequests,
  evaluateD1Usage,
  fetchD1Usage,
  formatWatchAlert,
  parseD1DatabaseStats,
  parseD1QueryStats,
  parseWebhookUrl,
  parseWindow,
  queriesWindowStart,
  sendWatchAlert
};
