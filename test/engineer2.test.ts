import { describe, expect, test } from "bun:test";
import { createRowGuard, type D1Like } from "../src/breaker.ts";
import { flaregateHook } from "../src/flaregate-hook.ts";
import {
  extractPrimaryTable,
  synthesizeIndexes,
  tableColumnNames,
  verifyIndex,
} from "../src/index-synth.ts";
import * as barrel from "../src/index.ts";
import { openSqlite } from "../src/sqlite.ts";
import {
  extractOrderByColumns,
  extractWhereColumns,
  outerQuerySql,
  parseExplainQueryPlan,
  stripSqlCommentsAndStrings,
} from "../src/xray.ts";

describe("Engineer2 #1 D1 exec pass-through", () => {
  test("wrapD1 does not observe legacy exec { count, duration }", async () => {
    const rg = createRowGuard({ maxRowsPerQuery: 1 });
    const host: D1Like = {
      prepare: () => {
        throw new Error("unused");
      },
      batch: async () => [],
      exec: async () => ({ count: 3, duration: 1.5 }),
    };
    const db = rg.wrapD1(host);
    expect(await db.exec!("PRAGMA whatever")).toEqual({ count: 3, duration: 1.5 });
    expect(rg.getRequestRowsRead()).toBe(0);
  });
});

describe("Engineer2 #2 quoted SQLite identifiers", () => {
  test("stripSqlCommentsAndStrings keeps double-quoted identifiers", () => {
    const sql = `SELECT * FROM "my table" WHERE "status" = 'paid' ORDER BY "user id"`;
    const stripped = stripSqlCommentsAndStrings(sql);
    expect(stripped).toContain('"status"');
    expect(stripped).toContain('"my table"');
    expect(stripped).toContain('"user id"');
    expect(stripped).not.toContain("paid");
  });

  test("extract WHERE/ORDER BY from quoted identifiers", () => {
    expect(
      extractWhereColumns(`SELECT * FROM t WHERE "status" = ? AND \`user_id\` = ?`),
    ).toEqual(["status", "user_id"]);
    expect(extractOrderByColumns(`SELECT * FROM t ORDER BY "user id" DESC`)).toEqual([
      "user id",
    ]);
  });

  test("EXPLAIN detail parses quoted table names with spaces", () => {
    const plan = parseExplainQueryPlan([
      { id: 1, parent: 0, detail: 'SCAN "my table"' },
      {
        id: 2,
        parent: 0,
        detail: 'SEARCH "my table" USING INDEX "idx my table" ("status"=?)',
      },
    ]);
    expect(plan[0]?.kind).toBe("SCAN");
    expect(plan[0]?.table).toBe("my table");
    expect(plan[1]?.kind).toBe("SEARCH");
    expect(plan[1]?.table).toBe("my table");
    expect(plan[1]?.index).toBe("idx my table");
    expect(plan[1]?.indexColumns).toEqual(["status"]);
  });

  test("extractPrimaryTable supports quoted names with spaces", () => {
    expect(extractPrimaryTable(`SELECT * FROM "my table" WHERE id = 1`)).toBe("my table");
  });
});

describe("Engineer2 #3 CTE WHERE leak + PRAGMA validation", () => {
  test("outerQuerySql drops CTE bodies", () => {
    const sql =
      "WITH c AS (SELECT * FROM archive WHERE old_col = 1) SELECT id FROM orders WHERE user_id = ?";
    expect(outerQuerySql(sql)).toMatch(/^SELECT id FROM orders WHERE user_id/i);
    expect(extractWhereColumns(sql)).toEqual(["user_id"]);
    expect(extractWhereColumns(sql)).not.toContain("old_col");
  });

  test("synthesizeIndexes does not pull CTE columns onto outer table", () => {
    const sql =
      "WITH c AS (SELECT * FROM archive WHERE old_col = 1) SELECT id FROM orders WHERE user_id = ?";
    const [idx] = synthesizeIndexes(sql, "orders");
    expect(idx?.columns).toEqual(["user_id"]);
    expect(idx?.columns).not.toContain("old_col");
  });

  test("PRAGMA table_info filters phantom columns; verifyIndex rejects bad candidate", async () => {
    const db = await openSqlite(":memory:");
    db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER)");
    db.exec("CREATE TABLE archive (old_col INTEGER)");
    const names = tableColumnNames(db, "orders");
    expect(names.has("user_id")).toBe(true);
    expect(names.has("old_col")).toBe(false);

    const [safe] = synthesizeIndexes(
      "SELECT id FROM orders WHERE user_id = ?",
      "orders",
      db,
    );
    expect(safe?.columns).toEqual(["user_id"]);

    // Without DB, a hand-built candidate with a fake column is rejected at verify.
    expect(() =>
      verifyIndex(db, "SELECT id FROM orders WHERE user_id = ?", [1], {
        table: "orders",
        columns: ["old_col", "user_id"],
        sql: 'CREATE INDEX IF NOT EXISTS "idx_bad" ON "orders" ("old_col", "user_id")',
        reason: "test",
      }),
    ).toThrow(/not on table/);

    db.close();
  });
});

describe("Engineer2 #4 flaregate mappings", () => {
  test("src modules infect redteam; jsr.json in config; barrel is broad", () => {
    expect(flaregateHook.infectedFiles(["src/xray.ts"])).toContain("test/redteam.test.ts");
    expect(flaregateHook.infectedFiles(["src/breaker.ts"])).toContain("test/redteam.test.ts");
    expect(flaregateHook.infectedFiles(["jsr.json"])).toContain("scripts/build.ts");
    const barrelInfected = flaregateHook.infectedFiles(["src/index.ts"]);
    expect(barrelInfected).toContain("test/index-synth.test.ts");
    expect(barrelInfected).toContain("test/redteam.test.ts");
    expect(barrelInfected).toContain("test/pass2.test.ts");
  });
});

describe("Engineer2 #5 shortHash not re-exported", () => {
  test("barrel does not export shortHash", () => {
    expect("shortHash" in barrel).toBe(false);
  });
});
