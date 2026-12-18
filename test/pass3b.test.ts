import { describe, expect, test } from "bun:test";
import { openSqlite } from "../src/sqlite.ts";
import {
  parseExplainQueryPlan,
  resolveSchemaTable,
  xrayQuery,
} from "../src/xray.ts";

describe("Pass3b #1 resolveSchemaTable attached DB safety", () => {
  test("strips only main/temp; aux.orders does not count main.orders", async () => {
    const db = await openSqlite(":memory:");
    db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY)");
    // 3 rows in main.orders
    db.exec("INSERT INTO orders DEFAULT VALUES");
    db.exec("INSERT INTO orders DEFAULT VALUES");
    db.exec("INSERT INTO orders DEFAULT VALUES");

    db.exec("ATTACH ':memory:' AS aux");
    db.exec("CREATE TABLE aux.orders (id INTEGER PRIMARY KEY)");
    // 1 row in aux.orders
    db.exec("INSERT INTO aux.orders DEFAULT VALUES");

    expect(resolveSchemaTable(db, "main.orders")).toEqual({ table: "orders" });
    // temp/main are the only schemas eligible for strip-to-bare.
    expect(resolveSchemaTable(db, "temp.orders")).toEqual({ table: "orders" });
    expect(resolveSchemaTable(db, "aux.orders").skipped).toMatch(/aux\.orders/);

    const main = xrayQuery(db, "SELECT * FROM main.orders");
    expect(main.scannedTables).toEqual(["orders"]);
    expect(main.rows_read).toBe(3);

    const aux = xrayQuery(db, "SELECT * FROM aux.orders");
    expect(aux.scannedTables).toEqual([]);
    expect(aux.findings.some((f) => f.code === "SKIPPED_RELATION")).toBe(true);
    // Must not silently report main's 3 rows as aux scan cost.
    expect(aux.rows_read).not.toBe(3);
    expect(aux.result_rows).toBe(1);

    db.close();
  });
});

describe("Pass3b #2 index names with spaces", () => {
  test("parseExplain keeps multi-word index names", () => {
    const plan = parseExplainQueryPlan([
      {
        id: 2,
        parent: 0,
        detail: "SEARCH orders USING COVERING INDEX ix st (status=?)",
      },
    ]);
    expect(plan[0]?.kind).toBe("SEARCH");
    expect(plan[0]?.index).toBe("ix st");
    expect(plan[0]?.indexColumns).toEqual(["status"]);
  });

  test("live EXPLAIN with spaced index name", async () => {
    const db = await openSqlite(":memory:");
    db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT)");
    db.exec(`CREATE INDEX "ix st" ON orders(status)`);
    db.exec("INSERT INTO orders VALUES (1, 'paid')");
    const result = xrayQuery(db, "SELECT * FROM orders WHERE status = ?", ["paid"]);
    expect(result.plan.some((p) => p.index === "ix st")).toBe(true);
    db.close();
  });
});
