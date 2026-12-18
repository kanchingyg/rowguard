import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import { openSqlite } from "../src/sqlite.ts";
import type { WatchFinding } from "../src/watch.ts";
import { formatWatchXray, placeholderCount, xrayWatchFindings } from "../src/watch-xray.ts";

const finding = (query: string): WatchFinding => ({
  kind: "rows_per_run",
  databaseId: "db",
  query,
  reported: 100_000,
  limit: 1_000,
  rows_read: 100_000,
  est_usd: 0.0001,
  message: "m",
});

describe("watch → xray", () => {
  test("placeholderCount reads bare and numbered placeholders, ignoring strings", () => {
    expect(placeholderCount("SELECT * FROM t WHERE a = ? AND b = ?")).toBe(2);
    expect(placeholderCount("SELECT * FROM t WHERE a = ?2 OR b = ?1")).toBe(2);
    expect(placeholderCount("SELECT '?' FROM t")).toBe(0);
  });

  test("flagged statements get a real plan and a candidate index; writes and unknown tables are skipped", async () => {
    const db = await openSqlite(":memory:");
    try {
      db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, status TEXT)");
      for (let i = 0; i < 200; i++) db.prepare("INSERT INTO orders (user_id, status) VALUES (?, ?)").run(i % 20, "paid");
      const scan = "SELECT id FROM orders WHERE user_id = ? AND status = ?";
      const items = xrayWatchFindings(db, [
        finding(scan),
        finding(scan), // same statement twice → X-rayed once
        finding("DELETE FROM orders WHERE id = ?"),
        finding("SELECT * FROM missing WHERE x = ?"),
        { ...finding(""), query: undefined } as unknown as WatchFinding,
      ]);
      expect(items).toHaveLength(3);
      expect(items[0]!.xray!.plan.some((p) => p.kind === "SCAN")).toBe(true);
      expect(items[0]!.xray!.rows_read).toBe(200);
      expect(items[0]!.index!.sql).toContain("CREATE INDEX");
      expect(items[1]!.skipped).toContain("SELECT");
      expect(items[2]!.skipped).toBeDefined();
      const text = formatWatchXray(items);
      expect(text).toContain("placeholders bound to NULL");
      expect(text).toContain("candidate (unverified)");
      expect(formatWatchXray([])).toBe("");
    } finally {
      db.close();
    }
  });

  test("cli rejects a missing --xray-db before any request", async () => {
    const cli = new URL("../src/cli.ts", import.meta.url).pathname;
    const env = { ...process.env, CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" };
    const r = await $`bun run ${cli} watch --xray-db ./no-such.sqlite`.env(env).nothrow().quiet();
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("--xray-db not found");
  });
});
