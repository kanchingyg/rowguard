import { describe, expect, test } from "bun:test";
import { synthesizeIndexes, verifyIndex } from "../src/index-synth.ts";
import { openSqlite } from "../src/sqlite.ts";

describe("synthesizeIndexes", () => {
  test("builds covering WHERE + ORDER BY candidate", () => {
    const sql =
      "SELECT id FROM orders WHERE user_id = ? AND status = ? ORDER BY created_at DESC";
    const [idx] = synthesizeIndexes(sql);
    expect(idx?.table).toBe("orders");
    expect(idx?.columns).toEqual(["user_id", "status", "created_at"]);
    expect(idx?.sql).toContain("CREATE INDEX");
    expect(idx?.sql).toContain("user_id");
  });
});

describe("verifyIndex", () => {
  test("proves >99% measured rows_read drop on real rows", async () => {
    const db = await openSqlite(":memory:");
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
    db.exec("BEGIN");
    for (let i = 0; i < 10_000; i++) {
      const uid = i % 500;
      const st = Math.floor(i / 500) % 2 === 0 ? "paid" : "pending";
      insert.run(uid, st, 1000, "2024-01-01");
    }
    db.exec("COMMIT");

    const sql =
      "SELECT id, user_id, status, amount_cents FROM orders WHERE user_id = ? AND status = ? ORDER BY created_at DESC";
    const report = verifyIndex(db, sql, [7, "paid"]);

    expect(report.before.rows_read).toBe(10_000);
    expect(report.before.result_rows).toBeGreaterThan(0);
    expect(report.after.result_rows).toBe(report.before.result_rows);
    expect(report.after.scannedTables).toEqual([]);
    expect(report.rows_read_reduction_pct).toBeGreaterThan(99);
    expect(report.verified).toBe(true);
    expect(report.est_usd_before).toBeGreaterThan(report.est_usd_after);
    // #11 — prefers scanned table from before when synthesizing.
    expect(report.index.table).toBe("orders");
    db.close();
  });

  // #12 — pct is 0 when before.rows_read === 0.
  test("reduction pct is 0 when before rows_read is 0", async () => {
    const db = await openSqlite(":memory:");
    db.exec(`CREATE TABLE empty (id INTEGER PRIMARY KEY, name TEXT)`);
    db.exec(`CREATE INDEX idx_empty_name ON empty(name)`);
    const report = verifyIndex(db, "SELECT id FROM empty WHERE name = ?", ["x"]);
    expect(report.before.rows_read).toBe(0);
    expect(report.rows_read_reduction_pct).toBe(0);
    db.close();
  });
});
