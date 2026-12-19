import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import {
  buildD1UsageRequests,
  CLOUDFLARE_GRAPHQL_ENDPOINT,
  evaluateD1Usage,
  fetchD1Usage,
  formatWatchAlert,
  parseD1DatabaseStats,
  parseD1QueryStats,
  parseWindow,
  sendWatchAlert,
  type D1Usage,
} from "../src/watch.ts";

const cli = `${import.meta.dir}/../src/cli.ts`;
const SINCE = new Date("2026-12-17T00:00:00Z");
const UNTIL = new Date("2026-12-18T00:00:00Z");
const SCAN_SQL = "SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC";
const POINT_SQL = "SELECT * FROM users WHERE id = ?";

function queriesBody() {
  return {
    data: {
      viewer: {
        accounts: [
          {
            d1QueriesAdaptiveGroups: [
              {
                count: 1_000,
                sum: { rowsRead: 500_000_000, rowsReturned: 20_000, rowsWritten: 0, queryDurationMs: 90_000 },
                dimensions: { query: SCAN_SQL, databaseId: "db-a" },
              },
              {
                count: 50_000,
                sum: { rowsRead: 50_000, rowsReturned: 50_000, rowsWritten: 0, queryDurationMs: 4_000 },
                dimensions: { query: POINT_SQL, databaseId: "db-a" },
              },
              { count: 3, sum: { rowsRead: 9 }, dimensions: { query: "", databaseId: "db-a" } },
            ],
          },
        ],
      },
    },
    errors: null,
  };
}

function databasesBody() {
  return {
    data: {
      viewer: {
        accounts: [
          {
            d1AnalyticsAdaptiveGroups: [
              {
                sum: { rowsRead: 500_050_000, rowsWritten: 10, readQueries: 51_000, writeQueries: 10 },
                dimensions: { databaseId: "db-a" },
              },
              { sum: { rowsRead: 1_000 }, dimensions: { databaseId: "db-b" } },
            ],
          },
        ],
      },
    },
    errors: null,
  };
}

function usage(): D1Usage {
  return {
    since: SINCE.toISOString(),
    until: UNTIL.toISOString(),
    queries: parseD1QueryStats(queriesBody()),
    databases: parseD1DatabaseStats(databasesBody()),
  };
}

describe("watch: GraphQL requests", () => {
  test("ask d1QueriesAdaptiveGroups for the top statements by rows read in the window", () => {
    const { queries, databases } = buildD1UsageRequests({
      accountId: "acc",
      since: SINCE,
      until: UNTIL,
      databaseId: "db-a",
      limit: 25,
    });
    expect(queries.query).toContain("d1QueriesAdaptiveGroups(limit: 25");
    expect(queries.query).toContain("orderBy: [sum_rowsRead_DESC]");
    expect(databases.query).toContain("d1AnalyticsAdaptiveGroups");
    expect(queries.variables).toEqual({
      accountTag: "acc",
      filter: {
        AND: [
          { datetimeHour_geq: SINCE.toISOString(), datetimeHour_leq: UNTIL.toISOString(), databaseId: "db-a" },
        ],
      },
    });
  });

  test("statements are clamped to Cloudflare's 7-day window; database totals keep the full window", async () => {
    const until = new Date("2026-12-18T00:00:00Z");
    const since = new Date("2026-12-04T00:00:00Z"); // 14 days
    const { queries, databases } = buildD1UsageRequests({ accountId: "acc", since, until });
    const qf = (queries.variables.filter as { AND: Array<Record<string, string>> }).AND[0]!;
    const df = (databases.variables.filter as { AND: Array<Record<string, string>> }).AND[0]!;
    expect(qf.datetimeHour_geq).toBe("2026-12-11T00:00:00.000Z");
    expect(df.datetimeHour_geq).toBe(since.toISOString());
    const fakeFetch = (async (_u: string | URL | Request, init?: RequestInit) =>
      new Response(JSON.stringify(String(init?.body).includes("d1QueriesAdaptiveGroups") ? queriesBody() : databasesBody()))) as typeof fetch;
    const usage = await fetchD1Usage({ accountId: "acc", apiToken: "tok", since, until, fetch: fakeFetch });
    expect(usage.queriesSince).toBe("2026-12-11T00:00:00.000Z");
    expect(formatWatchAlert(usage, [])).toContain("Statements cover 2026-12-11T00:00:00.000Z");
    const short = await fetchD1Usage({ accountId: "acc", apiToken: "tok", since: SINCE, until: UNTIL, fetch: fakeFetch });
    expect(short.queriesSince).toBeUndefined();
  });

  test("windows start at the top of the hour so the first bucket is kept", () => {
    const { queries, databases } = buildD1UsageRequests({
      accountId: "a",
      since: new Date("2026-12-17T10:42:13Z"),
      until: new Date("2026-12-17T16:10:00Z"),
    });
    for (const r of [queries, databases]) {
      expect((r.variables.filter as { AND: Array<Record<string, string>> }).AND[0]!.datetimeHour_geq).toBe("2026-12-17T10:00:00.000Z");
    }
  });

  test("cli validates --webhook before any request", async () => {
    const env = { ...process.env, CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" };
    const r = await $`bun run ${cli} watch --webhook http://example.com/x`.env(env).nothrow().quiet();
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("webhook URL must use https");
  });

  test("reject a bad limit or an empty window", () => {
    expect(() => buildD1UsageRequests({ accountId: "a", since: SINCE, until: UNTIL, limit: 0 })).toThrow(/limit/);
    expect(() => buildD1UsageRequests({ accountId: "a", since: SINCE, until: UNTIL, limit: 1.5 })).toThrow(/limit/);
    expect(() => buildD1UsageRequests({ accountId: "a", since: UNTIL, until: SINCE })).toThrow(/before/);
  });
});

describe("watch: parsing", () => {
  test("statements without SQL text are dropped; missing sums read as 0", () => {
    const q = parseD1QueryStats(queriesBody());
    expect(q).toHaveLength(2);
    expect(q[0]).toEqual({
      databaseId: "db-a",
      query: SCAN_SQL,
      runs: 1_000,
      rowsRead: 500_000_000,
      rowsReturned: 20_000,
      rowsWritten: 0,
      durationMs: 90_000,
    });
    const d = parseD1DatabaseStats(databasesBody());
    expect(d[1]).toEqual({ databaseId: "db-b", rowsRead: 1_000, rowsWritten: 0, readQueries: 0, writeQueries: 0 });
  });

  test("GraphQL errors and a missing account throw instead of reading as zero usage", () => {
    expect(() => parseD1QueryStats({ data: null, errors: [{ message: "not authorized" }] })).toThrow(/not authorized/);
    expect(() => parseD1QueryStats({ data: { viewer: { accounts: [] } } })).toThrow(/no account/);
  });
});

describe("watch: thresholds", () => {
  test("the scanning statement trips rows-per-run and the read ratio; the point lookup does not", () => {
    const findings = evaluateD1Usage(usage(), { maxRowsReadPerRun: 100_000, maxReadPerReturnedRatio: 1_000 });
    expect(findings.map((f) => f.kind).sort()).toEqual(["read_per_returned", "rows_per_run"]);
    for (const f of findings) {
      expect(f.query).toBe(SCAN_SQL);
      expect(f.rows_read).toBe(500_000_000);
      expect(f.est_usd).toBeCloseTo(0.5, 10);
    }
    expect(findings.find((f) => f.kind === "rows_per_run")?.reported).toBe(500_000);
    expect(findings.find((f) => f.kind === "read_per_returned")?.reported).toBe(25_000);
  });

  test("window totals per statement and per database fire only when set", () => {
    expect(evaluateD1Usage(usage(), {})).toEqual([]);
    const findings = evaluateD1Usage(usage(), { maxRowsReadPerQuery: 1_000_000, maxRowsReadPerDatabase: 1_000_000 });
    expect(findings.map((f) => `${f.kind}:${f.databaseId}`)).toEqual([
      "database_rows_total:db-a",
      "query_rows_total:db-a",
    ]);
  });

  test("the ratio check skips small statements and counts zero returned rows as one", () => {
    const tiny = { databaseId: "x", query: "SELECT 1", runs: 1, rowsRead: 500, rowsReturned: 0, rowsWritten: 0, durationMs: 1 };
    expect(evaluateD1Usage({ queries: [tiny], databases: [] }, { maxReadPerReturnedRatio: 10 })).toEqual([]);
    const empty = { ...tiny, rowsRead: 20_000 };
    const [f] = evaluateD1Usage({ queries: [empty], databases: [] }, { maxReadPerReturnedRatio: 10 });
    expect(f?.reported).toBe(20_000);
  });

  test("negative or non-finite thresholds are rejected", () => {
    expect(() => evaluateD1Usage(usage(), { maxRowsReadPerRun: -1 })).toThrow(/non-negative/);
    expect(() => evaluateD1Usage(usage(), { maxRowsReadPerDatabase: Number.NaN })).toThrow(/non-negative/);
  });
});

describe("watch: fetch + alert", () => {
  test("fetchD1Usage posts both queries with the bearer token", async () => {
    const calls: Array<{ url: string; auth: string | null; body: string }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body });
      const payload = body.includes("d1QueriesAdaptiveGroups") ? queriesBody() : databasesBody();
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as typeof fetch;
    const result = await fetchD1Usage({ accountId: "acc", apiToken: "tok", since: SINCE, until: UNTIL, fetch: fakeFetch });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.url).toBe(CLOUDFLARE_GRAPHQL_ENDPOINT);
      expect(c.auth).toBe("Bearer tok");
    }
    expect(result.queries).toHaveLength(2);
    expect(result.databases).toHaveLength(2);
  });

  test("an HTTP error from the API is reported, not swallowed", async () => {
    const fakeFetch = (async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
    await expect(
      fetchD1Usage({ accountId: "acc", apiToken: "tok", since: SINCE, until: UNTIL, fetch: fakeFetch }),
    ).rejects.toThrow(/HTTP 403/);
  });

  test("the alert labels sources honestly and the webhook gets text + findings", async () => {
    const u = usage();
    const findings = evaluateD1Usage(u, { maxRowsReadPerRun: 100_000 });
    const text = formatWatchAlert(u, findings);
    expect(text).toContain("reported by Cloudflare analytics");
    expect(text).toContain("parametric");
    expect(formatWatchAlert(u, [])).toContain("no D1 thresholds crossed");

    let posted: Record<string, unknown> = {};
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      posted = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response("ok");
    }) as typeof fetch;
    await sendWatchAlert("https://hooks.example.com/x", u, findings, fakeFetch);
    expect(posted.text).toBe(text);
    expect(posted.findings).toHaveLength(1);
    await expect(sendWatchAlert("http://hooks.example.com/x", u, findings, fakeFetch)).rejects.toThrow(/https/);
  });

  test("parseWindow accepts hours and days up to 31d", () => {
    expect(parseWindow("6h")).toBe(6 * 3_600_000);
    expect(parseWindow("7d")).toBe(7 * 86_400_000);
    expect(() => parseWindow("0h")).toThrow();
    expect(() => parseWindow("32d")).toThrow();
    expect(() => parseWindow("30m")).toThrow();
  });
});

describe("cli watch", () => {
  test("refuses to run without CLOUDFLARE_API_TOKEN", async () => {
    const result = await $`bun run ${cli} watch --account acc`
      .env({ ...process.env, CLOUDFLARE_API_TOKEN: "" })
      .nothrow()
      .quiet();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("CLOUDFLARE_API_TOKEN");
  });

  test("rejects unknown flags and bad windows before any request", async () => {
    const env = { ...process.env, CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" };
    const unknown = await $`bun run ${cli} watch --max-rows 5`.env(env).nothrow().quiet();
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr.toString()).toContain("unknown flag for watch: --max-rows");
    const window = await $`bun run ${cli} watch --since 90m`.env(env).nothrow().quiet();
    expect(window.exitCode).toBe(1);
    expect(window.stderr.toString()).toContain("window must look like");
  });
});

test("dist/watch.js is Workers-safe: no bun:/node: imports", async () => {
  const src = await Bun.file(`${import.meta.dir}/../dist/watch.js`).text();
  expect(src).not.toMatch(/from\s+["'](?:bun|node):/);
});
