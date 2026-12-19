#!/usr/bin/env node
/**
 * rowguard CLI — `rowguard xray`, `rowguard demo` and `rowguard watch`.
 */

import { existsSync } from "node:fs";
import { verifyIndex } from "./index-synth.ts";
import { estUsd, projectRowsAtScale } from "./pricing.ts";
import { openSqlite } from "./sqlite.ts";
import {
  evaluateD1Usage,
  fetchD1Usage,
  formatWatchAlert,
  parseWebhookUrl,
  parseWindow,
  sendWatchAlert,
  type WatchThresholds,
} from "./watch.ts";
import { formatWatchXray, xrayWatchFindings } from "./watch-xray.ts";
import { xrayQuery } from "./xray.ts";

const DEMO_SQL =
  "SELECT id, user_id, status, amount_cents FROM orders WHERE user_id = ? AND status = ? ORDER BY created_at DESC";

function printHelp(): void {
  console.log(`rowguard — D1 / DO SQLite row-read X-ray, verified index synth, analytics watch

Usage:
  rowguard demo [--rows N] [--user-id N] [--status paid|pending]
  rowguard xray --db PATH --sql SQL [--param V ...] [--fail-on-scan] [--max-rows N]
  rowguard watch [--account ID] [--database ID] [--since 24h] [--limit N]
                 [--max-rows-per-run N] [--max-read-ratio N]
                 [--max-rows-per-query N] [--max-rows-per-db N]
                 [--webhook https://…] [--json] [--xray-db PATH]
  rowguard help

Commands:
  demo   Seed a realistic orders table, X-ray an unindexed query, synthesize
         CREATE INDEX, re-measure, and prove the rows_read drop.
  xray   Run EXPLAIN QUERY PLAN + measured rows_read on an existing SQLite file.
         Exit 2 when --fail-on-scan trips or --max-rows is exceeded (CI gate).
  watch  Read rows read per statement and per database from Cloudflare's D1
         analytics (GraphQL API) and flag what crosses a threshold. Exit 2 when
         anything does; --webhook also posts the alert. Needs
         CLOUDFLARE_API_TOKEN (Account Analytics Read) and --account or
         CLOUDFLARE_ACCOUNT_ID. Defaults: --max-rows-per-run 100000,
         --max-read-ratio 1000; the window totals are off unless set.
         --xray-db PATH X-rays each flagged statement on a local copy
         (placeholders bound to NULL) and proposes an unverified index.

Notes:
  rows_read is measured on the live DB (COUNT(*) for SCANs). est_usd is a
  parametric projection at $0.001 / 1M rows read — not measured billing.
  SEARCH with residual WHERE filters, joins or aggregates marks rows_read as a lower bound.
  watch figures are reported by Cloudflare analytics (per-statement ones are
  sampled estimates) and arrive minutes late; the breaker is the in-request stop.
`);
}

const VALUE_FLAGS = new Set([
  "db",
  "sql",
  "param",
  "rows",
  "user-id",
  "status",
  "max-rows",
  "account",
  "database",
  "since",
  "limit",
  "max-rows-per-run",
  "max-read-ratio",
  "max-rows-per-query",
  "max-rows-per-db",
  "webhook",
  "xray-db",
]);

const COMMAND_FLAGS: Record<string, readonly string[]> = {
  demo: ["rows", "user-id", "status"],
  xray: ["db", "sql", "param", "fail-on-scan", "max-rows"],
  watch: [
    "account",
    "database",
    "since",
    "limit",
    "max-rows-per-run",
    "max-read-ratio",
    "max-rows-per-query",
    "max-rows-per-db",
    "webhook",
    "json",
    "xray-db",
  ],
};

/** A mistyped gate flag must fail loudly, not pass CI. */
function assertKnownFlag(cmd: string, key: string): void {
  const known = COMMAND_FLAGS[cmd];
  if (known && !known.includes(key)) throw new Error(`unknown flag for ${cmd}: --${key}`);
}

function parseArgs(argv: string[]): {
  cmd: string;
  flags: Record<string, string | boolean>;
  params: string[];
} {
  const [cmd = "help", ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  const params: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        const key = a.slice(2, eq);
        const val = a.slice(eq + 1);
        assertKnownFlag(cmd, key);
        if (!VALUE_FLAGS.has(key)) throw new Error(`--${key} does not take a value`);
        if (val === "" && key !== "param") throw new Error(`missing value for --${key}`);
        if (key === "param") params.push(val);
        else flags[key] = val;
        continue;
      }
      const key = a.slice(2);
      assertKnownFlag(cmd, key);
      if (VALUE_FLAGS.has(key)) {
        const next = rest[i + 1];
        if (next === undefined) {
          throw new Error(`missing value for --${key}`);
        }
        i++;
        if (key === "param") params.push(next);
        else flags[key] = next;
      } else {
        flags[key] = true;
      }
    } else if (COMMAND_FLAGS[cmd]) {
      throw new Error(`unexpected argument: ${a}`);
    }
  }
  return { cmd, flags, params };
}

function fmtUsd(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.000001) return `$${n.toExponential(2)}`;
  if (n < 0.01) return `$${n.toFixed(6)}`;
  return `$${n.toFixed(4)}`;
}

function fmtInt(n: number): string {
  return n.toLocaleString("en-US");
}

function requirePositiveInt(raw: string | boolean | undefined, flag: string, fallback: number): number {
  if (raw === undefined || raw === true) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer (got ${String(raw)})`);
  }
  return n;
}

function requireNonNegativeInt(
  raw: string | boolean | undefined,
  flag: string,
  fallback: number,
): number {
  if (raw === undefined || raw === true) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative integer (got ${String(raw)})`);
  }
  return n;
}

function requireFiniteNumber(raw: string | boolean | undefined, flag: string, fallback: number): number {
  if (raw === undefined || raw === true) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${flag} must be a finite number (got ${String(raw)})`);
  }
  return n;
}

async function runDemo(flags: Record<string, string | boolean>): Promise<void> {
  const rows = requirePositiveInt(flags.rows, "--rows", 100_000);
  const userId = requireFiniteNumber(flags["user-id"], "--user-id", 7);
  const status = String(flags.status ?? "paid");

  console.log(`rowguard demo — seeding orders with ${fmtInt(rows)} rows…`);
  const db = await openSqlite(":memory:");
  try {
    db.exec(`
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    const insert = db.prepare(
      "INSERT INTO orders (user_id, status, amount_cents, created_at) VALUES (?, ?, ?, ?)",
    );
    const started = Date.now();
    db.exec("BEGIN");
    for (let i = 0; i < rows; i++) {
      const uid = i % 500;
      const st = Math.floor(i / 500) % 2 === 0 ? "paid" : "pending";
      insert.run(uid, st, 1000 + (i % 5000), `2024-01-${String((i % 28) + 1).padStart(2, "0")}`);
    }
    db.exec("COMMIT");
    console.log(`seeded in ${Date.now() - started}ms\n`);

    const params = [userId, status];
    console.log(`query: ${DEMO_SQL}`);
    console.log(`params: user_id=${userId} status=${status}\n`);

    console.log("── before (unindexed) ──");
    const before = xrayQuery(db, DEMO_SQL, params);
    for (const step of before.plan) {
      console.log(`  plan: ${step.detail}`);
    }
    for (const f of before.findings) {
      console.log(`  finding: [${f.code}] ${f.message}`);
    }
    console.log(`  measured rows_read: ${fmtInt(before.rows_read)}`);
    console.log(`  result_rows:        ${fmtInt(before.result_rows)}`);
    console.log(`  est_usd (parametric, this query): ${fmtUsd(before.est_usd)}`);
    const scale1m = projectRowsAtScale(before.rows_read, 1_000_000);
    console.log(
      `  est_usd @ 1M identical queries (parametric): ${fmtUsd(estUsd(scale1m))}`,
    );

    console.log("\n── synthesize + verify ──");
    const report = verifyIndex(db, DEMO_SQL, params);
    console.log(`  ${report.index.sql}`);
    console.log(`  reason: ${report.index.reason}`);

    console.log("\n── after (indexed) ──");
    for (const step of report.after.plan) {
      console.log(`  plan: ${step.detail}`);
    }
    console.log(`  measured rows_read: ${fmtInt(report.after.rows_read)}`);
    console.log(`  result_rows:        ${fmtInt(report.after.result_rows)}`);
    console.log(`  est_usd (parametric, this query): ${fmtUsd(report.est_usd_after)}`);
    console.log(
      `  rows_read reduction: ${report.rows_read_reduction_pct.toFixed(2)}% ` +
        `(${fmtInt(report.before.rows_read)} → ${fmtInt(report.after.rows_read)})`,
    );
    console.log(`  verified: ${report.verified ? "yes" : "no"}`);

    if (!report.verified || report.rows_read_reduction_pct <= 99) {
      console.error(
        `\nERROR: expected verified >99% rows_read drop, got verified=${report.verified} pct=${report.rows_read_reduction_pct.toFixed(2)}%`,
      );
      process.exitCode = 1;
      return;
    }

    console.log("\nOK — index cut measured rows_read by >99%.");
  } finally {
    db.close();
  }
}

async function runXray(
  flags: Record<string, string | boolean>,
  params: string[],
): Promise<void> {
  const dbPath = String(flags.db ?? "");
  const sql = String(flags.sql ?? "");
  if (!dbPath || !sql) {
    console.error("rowguard xray requires --db PATH and --sql SQL");
    process.exitCode = 1;
    return;
  }
  if (!existsSync(dbPath)) {
    console.error(`rowguard xray: database not found: ${dbPath}`);
    process.exitCode = 1;
    return;
  }
  const db = await openSqlite(dbPath, { readonly: true });
  try {
    const result = xrayQuery(db, sql, params);
    console.log(JSON.stringify(result, null, 2));

    let gateFailed = false;
    const skippedScan =
      result.plan.some((p) => p.kind === "SCAN") &&
      result.findings.some((f) => f.code === "SKIPPED_RELATION");
    if (
      flags["fail-on-scan"] &&
      (result.scannedTables.length > 0 || skippedScan)
    ) {
      const target =
        result.scannedTables.length > 0
          ? result.scannedTables.join(", ")
          : "unresolved SCAN relation";
      console.error(`CI gate: --fail-on-scan tripped on SCAN of ${target}`);
      gateFailed = true;
    }
    if (flags["max-rows"] !== undefined && flags["max-rows"] !== true) {
      const maxRows = requireNonNegativeInt(flags["max-rows"], "--max-rows", 0);
      if (result.rows_read > maxRows) {
        console.error(
          `CI gate: --max-rows ${maxRows} exceeded (rows_read=${result.rows_read})`,
        );
        gateFailed = true;
      }
    }
    if (gateFailed) process.exitCode = 2;
  } finally {
    db.close();
  }
}

function optionalNonNegative(raw: string | boolean | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  return requireNonNegativeInt(raw, flag, 0);
}

async function runWatch(
  flags: Record<string, string | boolean>,
  env: Record<string, string | undefined> = process.env,
  doFetch: typeof fetch = fetch,
): Promise<void> {
  const apiToken = env.CLOUDFLARE_API_TOKEN ?? "";
  const accountId = String(flags.account ?? env.CLOUDFLARE_ACCOUNT_ID ?? "");
  if (!apiToken) {
    // The token is read from the environment only, so it never lands in shell history.
    throw new Error("rowguard watch needs CLOUDFLARE_API_TOKEN (Account Analytics Read)");
  }
  if (!accountId) throw new Error("rowguard watch needs --account ID or CLOUDFLARE_ACCOUNT_ID");
  const xrayDb = typeof flags["xray-db"] === "string" ? flags["xray-db"] : undefined;
  if (xrayDb !== undefined && !existsSync(xrayDb)) throw new Error(`rowguard watch: --xray-db not found: ${xrayDb}`);
  if (flags.webhook !== undefined) {
    if (typeof flags.webhook !== "string") throw new Error("--webhook needs an https URL");
    parseWebhookUrl(flags.webhook);
  }
  const windowMs = parseWindow(String(flags.since ?? "24h"));
  const until = new Date();
  const since = new Date(until.getTime() - windowMs);
  const thresholds: WatchThresholds = {
    maxRowsReadPerRun: optionalNonNegative(flags["max-rows-per-run"], "--max-rows-per-run") ?? 100_000,
    maxReadPerReturnedRatio: optionalNonNegative(flags["max-read-ratio"], "--max-read-ratio") ?? 1_000,
    maxRowsReadPerQuery: optionalNonNegative(flags["max-rows-per-query"], "--max-rows-per-query"),
    maxRowsReadPerDatabase: optionalNonNegative(flags["max-rows-per-db"], "--max-rows-per-db"),
  };
  const usage = await fetchD1Usage({
    accountId,
    apiToken,
    since,
    until,
    databaseId: typeof flags.database === "string" ? flags.database : undefined,
    limit: requirePositiveInt(flags.limit, "--limit", 50),
    fetch: doFetch,
  });
  const findings = evaluateD1Usage(usage, thresholds);
  let xray: ReturnType<typeof xrayWatchFindings> = [];
  if (xrayDb !== undefined && findings.length > 0) {
    const db = await openSqlite(xrayDb, { readonly: true });
    try {
      xray = xrayWatchFindings(db, findings);
    } finally {
      db.close();
    }
  }
  if (flags.json) {
    console.log(JSON.stringify({ since: usage.since, until: usage.until, thresholds, findings, xray, usage }, null, 2));
  } else {
    console.log(formatWatchAlert(usage, findings) + formatWatchXray(xray));
  }
  if (findings.length > 0) {
    if (typeof flags.webhook === "string") await sendWatchAlert(flags.webhook, usage, findings, doFetch);
    process.exitCode = 2;
  }
}

async function main(): Promise<void> {
  try {
    const { cmd, flags, params } = parseArgs(process.argv.slice(2));
    switch (cmd) {
      case "demo":
        await runDemo(flags);
        break;
      case "xray":
        await runXray(flags, params);
        break;
      case "watch":
        await runWatch(flags);
        break;
      case "help":
      case "--help":
      case "-h":
        printHelp();
        break;
      default:
        console.error(`unknown command: ${cmd}`);
        printHelp();
        process.exitCode = 1;
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

await main();
