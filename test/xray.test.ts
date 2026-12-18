import { describe, expect, test } from "bun:test";
import { openSqlite } from "../src/sqlite.ts";
import {
  assertSelectOnly,
  extractOrderByColumns,
  extractWhereColumns,
  hasSelectStarNoLimit,
  parseExplainQueryPlan,
  stripSqlCommentsAndStrings,
  xrayQuery,
} from "../src/xray.ts";

describe("SQL helpers", () => {
  test("extractWhereColumns", () => {
    expect(extractWhereColumns("SELECT * FROM t WHERE user_id = ? AND status = ?")).toEqual([
      "user_id",
      "status",
    ]);
  });

  test("extractOrderByColumns", () => {
    expect(extractOrderByColumns("SELECT * FROM t ORDER BY created_at DESC, id")).toEqual([
      "created_at",
      "id",
    ]);
  });

  test("hasSelectStarNoLimit", () => {
    expect(hasSelectStarNoLimit("SELECT * FROM t")).toBe(true);
    expect(hasSelectStarNoLimit("SELECT t.* FROM t")).toBe(true);
    expect(hasSelectStarNoLimit("SELECT * FROM t LIMIT 10")).toBe(false);
    expect(hasSelectStarNoLimit("SELECT id FROM t")).toBe(false);
  });

  test("parseExplainQueryPlan classifies SCAN and SEARCH", () => {
    const plan = parseExplainQueryPlan([
      { id: 2, parent: 0, detail: "SCAN orders" },
      { id: 3, parent: 0, detail: "SEARCH orders USING INDEX idx_orders_user_id (user_id=?)" },
    ]);
    expect(plan[0]?.kind).toBe("SCAN");
    expect(plan[0]?.table).toBe("orders");
    expect(plan[1]?.kind).toBe("SEARCH");
    expect(plan[1]?.index).toBe("idx_orders_user_id");
  });

  // #4 — SCAN … USING COVERING INDEX stays SCAN.
  test("SCAN USING COVERING INDEX is kind SCAN with index", () => {
    const plan = parseExplainQueryPlan([
      {
        id: 2,
        parent: 0,
        detail: "SCAN orders USING COVERING INDEX sqlite_autoindex_orders_1",
      },
    ]);
    expect(plan[0]?.kind).toBe("SCAN");
    expect(plan[0]?.table).toBe("orders");
    expect(plan[0]?.index).toBe("sqlite_autoindex_orders_1");
  });

  // #5 — non-table SCAN targets are OTHER.
  test("SCAN CONSTANT ROW / SUBQUERY classified as OTHER", () => {
    const plan = parseExplainQueryPlan([
      { id: 1, parent: 0, detail: "SCAN CONSTANT ROW" },
      { id: 2, parent: 0, detail: "SCAN SUBQUERY 1" },
      { id: 3, parent: 0, detail: "SCAN CO-ROUTINE 2" },
    ]);
    expect(plan.every((p) => p.kind === "OTHER")).toBe(true);
    expect(plan.every((p) => p.table === undefined)).toBe(true);
  });

  // #11 — strip comments/strings; BETWEEN; reject keywords/numerics.
  test("stripSqlCommentsAndStrings and WHERE BETWEEN", () => {
    const sql = `
      -- ignore user_id = 1
      SELECT * FROM t
      /* status = 'x' */
      WHERE amount BETWEEN ? AND ? AND 'status' = status
    `;
    expect(stripSqlCommentsAndStrings(sql)).not.toContain("ignore");
    expect(extractWhereColumns(sql)).toEqual(["amount"]);
    expect(extractWhereColumns("SELECT * FROM t WHERE 1 = 1")).toEqual([]);
  });
});

describe("xrayQuery measured rows_read", () => {
  test("SCAN reports measured table COUNT(*), not invented stats", async () => {
    const db = await openSqlite(":memory:");
    db.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, sku TEXT, active INTEGER)`);
    const insert = db.prepare("INSERT INTO items (sku, active) VALUES (?, ?)");
    db.exec("BEGIN");
    for (let i = 0; i < 500; i++) insert.run(`sku-${i}`, i % 2);
    db.exec("COMMIT");

    const result = xrayQuery(db, "SELECT id FROM items WHERE sku = ?", ["sku-42"]);
    expect(result.plan.some((p) => p.kind === "SCAN")).toBe(true);
    expect(result.rows_read).toBe(500);
    expect(result.result_rows).toBe(1);
    expect(result.findings.some((f) => f.code === "FULL_SCAN")).toBe(true);
    expect(result.est_usd).toBeGreaterThan(0);
    db.close();
  });

  test("measurement uses COUNT(*), not planner stats", async () => {
    const db = await openSqlite(":memory:");
    db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)`);
    db.exec(`INSERT INTO t (name) VALUES ('a'), ('b'), ('c')`);
    try {
      db.exec("ANALYZE");
    } catch {
      // optional
    }
    const result = xrayQuery(db, "SELECT * FROM t WHERE name = ?", ["a"]);
    expect(result.rows_read).toBe(3);
    expect(result.scannedTables).toEqual(["t"]);
    db.close();
  });

  // #4 — COUNT(*) via covering index still measures table rows.
  test("SELECT COUNT(*) with covering index reports table COUNT(*)", async () => {
    const db = await openSqlite(":memory:");
    db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL)`);
    db.exec(`CREATE INDEX idx_orders_user_id ON orders(user_id)`);
    const insert = db.prepare("INSERT INTO orders (user_id) VALUES (?)");
    db.exec("BEGIN");
    for (let i = 0; i < 1000; i++) insert.run(i % 10);
    db.exec("COMMIT");

    const result = xrayQuery(db, "SELECT COUNT(*) AS c FROM orders");
    const covering = result.plan.find((p) => /COVERING INDEX/i.test(p.detail));
    if (covering) {
      expect(covering.kind).toBe("SCAN");
      expect(result.rows_read).toBe(1000);
    } else {
      // Some SQLite builds may SCAN the table instead — still must be table count.
      expect(result.rows_read).toBe(1000);
    }
    db.close();
  });

  // #5 — CONSTANT ROW plans do not crash measurement.
  test("xrayQuery tolerates SCAN CONSTANT ROW plans", async () => {
    const db = await openSqlite(":memory:");
    const result = xrayQuery(db, "SELECT 1 AS x");
    expect(result.rows_read).toBeGreaterThanOrEqual(0);
    expect(result.result_rows).toBe(1);
    db.close();
  });

  // #6 — mutating SQL rejected.
  test("assertSelectOnly / xrayQuery reject mutating SQL", async () => {
    expect(() => assertSelectOnly("DELETE FROM t")).toThrow(/SELECT\/WITH\/VALUES/);
    expect(() => assertSelectOnly("INSERT INTO t VALUES (1)")).toThrow();
    const db = await openSqlite(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    expect(() => xrayQuery(db, "DELETE FROM t")).toThrow(/SELECT\/WITH\/VALUES/);
    db.close();
  });

  // #11 — CTE WITH + qualified star.
  test("CTE WITH extract and SELECT alias.*", async () => {
    expect(hasSelectStarNoLimit("WITH c AS (SELECT 1 AS id) SELECT c.* FROM c")).toBe(true);
    const db = await openSqlite(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)");
    db.exec("INSERT INTO t (n) VALUES (1), (2)");
    const result = xrayQuery(
      db,
      "WITH c AS (SELECT * FROM t) SELECT id FROM c WHERE id = ?",
      [1],
    );
    expect(result.result_rows).toBe(1);
    db.close();
  });
});
