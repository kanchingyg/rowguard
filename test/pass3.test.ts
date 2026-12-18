import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { synthesizeIndexes } from "../src/index-synth.ts";
import { openSqlite } from "../src/sqlite.ts";
import {
  assertSelectOnly,
  extractCteNames,
  extractWhereColumns,
  parseExplainQueryPlan,
  unwrapIdent,
  xrayQuery,
} from "../src/xray.ts";

const cli = `${import.meta.dir}/../src/cli.ts`;

describe("Pass3 #1 FULL_SCAN spaced / schema tables", () => {
  test("parseExplain captures SCAN my table and SCAN main.orders", () => {
    const plan = parseExplainQueryPlan([
      { id: 1, parent: 0, detail: "SCAN my table" },
      { id: 2, parent: 0, detail: "SCAN main.orders" },
      {
        id: 3,
        parent: 0,
        detail: "SEARCH main.orders USING INDEX idx_orders_user_id (user_id=?)",
      },
    ]);
    expect(plan[0]?.kind).toBe("SCAN");
    expect(plan[0]?.table).toBe("my table");
    expect(plan[1]?.kind).toBe("SCAN");
    expect(plan[1]?.table).toBe("main.orders");
    expect(plan[2]?.kind).toBe("SEARCH");
    expect(plan[2]?.table).toBe("main.orders");
    expect(plan[2]?.index).toBe("idx_orders_user_id");
  });

  test("xrayQuery measures FULL_SCAN on spaced and schema-qualified tables", async () => {
    const db = await openSqlite(":memory:");
    db.exec(`CREATE TABLE "my table" (id INTEGER PRIMARY KEY)`);
    db.exec(`INSERT INTO "my table" DEFAULT VALUES`);
    db.exec(`INSERT INTO "my table" DEFAULT VALUES`);
    db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY)`);
    db.exec(`INSERT INTO orders DEFAULT VALUES`);

    const spaced = xrayQuery(db, `SELECT * FROM "my table"`);
    expect(spaced.plan[0]?.table).toBe("my table");
    expect(spaced.scannedTables).toContain("my table");
    expect(spaced.rows_read).toBe(2);
    expect(spaced.findings.some((f) => f.code === "FULL_SCAN")).toBe(true);
    expect(spaced.findings.some((f) => f.code === "SKIPPED_RELATION")).toBe(false);

    const schema = xrayQuery(db, `SELECT * FROM main.orders`);
    expect(schema.scannedTables).toContain("orders");
    expect(schema.rows_read).toBe(1);
    expect(schema.findings.some((f) => f.code === "FULL_SCAN")).toBe(true);

    db.close();
  });

  test("--fail-on-scan exits 2 for spaced-table FULL_SCAN", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rowguard-"));
    const dbPath = join(dir, "t.sqlite");
    try {
      const seed = new Database(dbPath);
      seed.exec(`CREATE TABLE "my table" (id INTEGER PRIMARY KEY); INSERT INTO "my table" DEFAULT VALUES;`);
      seed.close();
      const result =
        await $`bun run ${cli} xray --db ${dbPath} --sql ${'SELECT * FROM "my table"'} --fail-on-scan`
          .nothrow()
          .quiet();
      expect(result.exitCode).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Pass3 #2 assertSelectOnly quoted keywords + replace()", () => {
  test("allows quoted delete identifiers and replace() function", () => {
    expect(() => assertSelectOnly(`SELECT "delete" FROM logs`)).not.toThrow();
    expect(() => assertSelectOnly(`SELECT [delete] FROM logs`)).not.toThrow();
    expect(() => assertSelectOnly("SELECT `delete` FROM logs")).not.toThrow();
    expect(() =>
      assertSelectOnly(`SELECT replace(status, 'a', 'b') FROM orders`),
    ).not.toThrow();
  });

  test("still rejects real DELETE / REPLACE INTO", () => {
    expect(() => assertSelectOnly(`DELETE FROM logs`)).toThrow(/mutat|SELECT/i);
    expect(() =>
      assertSelectOnly(`WITH c AS (SELECT 1) DELETE FROM orders`),
    ).toThrow(/mutat/i);
    expect(() => assertSelectOnly(`REPLACE INTO orders VALUES (1)`)).toThrow(
      /mutat|SELECT\/WITH\/VALUES/i,
    );
  });
});

describe("Pass3 #3 synthesizeIndexes skips CTE names", () => {
  test("extractCteNames + no index on CTE without db", () => {
    const sql =
      "WITH active AS (SELECT * FROM orders) SELECT * FROM active WHERE status = 'paid'";
    expect([...extractCteNames(sql)]).toContain("active");
    expect(synthesizeIndexes(sql)).toEqual([]);
    expect(synthesizeIndexes(sql, "active")).toEqual([]);
  });
});

describe("Pass3 #4 escaped double-quotes in identifiers", () => {
  test("unwrapIdent and WHERE extract handle a\"\"b", () => {
    expect(unwrapIdent(`"a""b"`)).toBe(`a"b`);
    expect(extractWhereColumns(`SELECT * FROM t WHERE "a""b" = ?`)).toEqual([`a"b`]);
  });
});
