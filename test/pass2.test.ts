import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  createRowGuard,
  RowGuardTripError,
  type D1Like,
  type D1PreparedStatementLike,
  type D1ResultLike,
  type SqlStorageCursorLike,
  type SqlStorageLike,
} from "../src/breaker.ts";
import { synthesizeIndexes } from "../src/index-synth.ts";
import { openSqlite } from "../src/sqlite.ts";
import { assertSelectOnly, xrayQuery } from "../src/xray.ts";

const cli = `${import.meta.dir}/../src/cli.ts`;

function mockStmt(rowsRead: number, rows: Record<string, unknown>[] = [{ id: 1 }]): D1PreparedStatementLike {
  const result: D1ResultLike & { results: Record<string, unknown>[] } = {
    success: true,
    meta: { rows_read: rowsRead },
    results: rows,
  };
  const stmt: D1PreparedStatementLike = {
    bind() {
      return stmt;
    },
    async run() {
      return result;
    },
    async all() {
      return result;
    },
    async first() {
      return rows[0] ?? null;
    },
    async raw() {
      return rows.map((r) => Object.values(r));
    },
  };
  return stmt;
}

describe("Pass2 #1 writable CTEs", () => {
  test("assertSelectOnly rejects WITH … DELETE/UPDATE", () => {
    expect(() =>
      assertSelectOnly("WITH c AS (SELECT 1) DELETE FROM orders WHERE id IN c"),
    ).toThrow(/mutat/i);
    expect(() =>
      assertSelectOnly("WITH c AS (SELECT 1 AS id) UPDATE orders SET x = 1 WHERE id IN (SELECT id FROM c)"),
    ).toThrow(/mutat/i);
  });

  test("xrayQuery rejects writable CTE on live DB", async () => {
    const db = await openSqlite(":memory:");
    db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY)");
    db.exec("INSERT INTO orders DEFAULT VALUES");
    expect(() =>
      xrayQuery(db, "WITH c AS (SELECT 1) DELETE FROM orders"),
    ).toThrow(/mutat|SELECT\/WITH\/VALUES/i);
    const count = db.prepare("SELECT COUNT(*) AS c FROM orders").get();
    expect(count?.c).toBe(1);
    db.close();
  });
});

describe("Pass2 #2/#3/#4 breaker sync + batch + warn", () => {
  test("non-finite rowsRead does not corrupt requestRows to NaN", () => {
    let reads = 0;
    const cursor: SqlStorageCursorLike = {
      get rowsRead() {
        // First sync sees NaN-like; later a real count.
        return reads++ === 0 ? Number.NaN : 5;
      },
      get rowsWritten() {
        return 0;
      },
      get columnNames() {
        return [];
      },
      next() {
        return { done: true, value: undefined };
      },
      toArray() {
        return [];
      },
      one() {
        throw new Error("no");
      },
      raw() {
        return (function* () {})();
      },
      [Symbol.iterator]() {
        return this;
      },
    };
    const sql: SqlStorageLike = {
      exec(_query: string, ..._bindings: unknown[]) {
        return cursor;
      },
    };
    const rg = createRowGuard({ maxRowsPerQuery: 100 });
    rg.wrapSqlStorage(sql).exec("SELECT 1").toArray();
    expect(Number.isNaN(rg.getRequestRowsRead())).toBe(false);
    expect(rg.getRequestRowsRead()).toBeGreaterThanOrEqual(0);
  });

  test("batch([]) does not throw TypeError when over request budget", async () => {
    const rg = createRowGuard({ maxRowsPerRequest: 10 });
    const host: D1Like = {
      prepare: (_query: string) => mockStmt(20),
      batch: async () => [],
    };
    const db = rg.wrapD1(host);
    await db.prepare("SELECT 1").all().catch(() => undefined);
    // requestRows already over; empty batch must still trip cleanly (no TypeError).
    await expect(db.batch([])).rejects.toBeInstanceOf(RowGuardTripError);
  });

  test("observe trips once when both query and request limits exceeded", async () => {
    const trips: string[] = [];
    const rg = createRowGuard({
      maxRowsPerQuery: 5,
      maxRowsPerRequest: 5,
      onTrip: (info) => trips.push(info.scope),
    });
    const host: D1Like = {
      prepare: (_query: string) => mockStmt(100),
      batch: async () => [],
    };
    const db = rg.wrapD1(host);
    await expect(db.prepare("SELECT 1").all()).rejects.toBeInstanceOf(RowGuardTripError);
    expect(trips).toEqual(["query"]);
  });

  test("warn mode fires onTrip at most once per cursor", () => {
    const trips: number[] = [];
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: i }));
    let i = 0;
    const cursor: SqlStorageCursorLike = {
      get rowsRead() {
        return Math.min(i, rows.length) * 10;
      },
      get rowsWritten() {
        return 0;
      },
      get columnNames() {
        return ["id"];
      },
      next() {
        if (i >= rows.length) return { done: true, value: undefined };
        return { done: false, value: rows[i++]! };
      },
      toArray() {
        return rows;
      },
      one() {
        return rows[0]!;
      },
      raw() {
        return (function* () {
          for (const r of rows) yield Object.values(r);
        })();
      },
      [Symbol.iterator]() {
        return this;
      },
    };
    const rg = createRowGuard({
      maxRowsPerQuery: 5,
      mode: "warn",
      onTrip: () => trips.push(1),
    });
    const host: SqlStorageLike = {
      exec(_query: string, ..._bindings: unknown[]) {
        return cursor;
      },
    };
    const sql = rg.wrapSqlStorage(host);
    for (const _ of sql.exec("SELECT * FROM t")) {
      /* drain */
    }
    expect(trips.length).toBe(1);
  });

  test("raw() syncs per yielded row so oversize cursors trip early", () => {
    let yielded = 0;
    const cursor: SqlStorageCursorLike = {
      get rowsRead() {
        return yielded * 10;
      },
      get rowsWritten() {
        return 0;
      },
      get columnNames() {
        return ["id"];
      },
      next() {
        return { done: true, value: undefined };
      },
      toArray() {
        return [];
      },
      one() {
        throw new Error("no");
      },
      raw() {
        return (function* () {
          for (let n = 0; n < 100; n++) {
            yielded = n + 1;
            yield [n];
          }
        })();
      },
      [Symbol.iterator]() {
        return this;
      },
    };
    const rg = createRowGuard({ maxRowsPerQuery: 25 });
    const host: SqlStorageLike = {
      exec(_query: string, ..._bindings: unknown[]) {
        return cursor;
      },
    };
    const sql = rg.wrapSqlStorage(host);
    expect(() => {
      for (const _ of sql.exec("SELECT * FROM t").raw()) {
        /* trip mid-stream */
      }
    }).toThrow(RowGuardTripError);
    expect(yielded).toBeLessThan(100);
  });

  test("SQLite error is not masked by RowGuardTripError in finally sync", () => {
    const cursor: SqlStorageCursorLike = {
      get rowsRead() {
        return 999;
      },
      get rowsWritten() {
        return 0;
      },
      get columnNames() {
        return [];
      },
      next() {
        return { done: true, value: undefined };
      },
      toArray() {
        throw new Error("SQLITE_BUSY");
      },
      one() {
        throw new Error("SQLITE_BUSY");
      },
      raw() {
        return (function* () {})();
      },
      [Symbol.iterator]() {
        return this;
      },
    };
    // High query limit so initial sync does not trip before toArray throws.
    const rg = createRowGuard({ maxRowsPerQuery: 10_000 });
    const host: SqlStorageLike = {
      exec(_query: string, ..._bindings: unknown[]) {
        return cursor;
      },
    };
    const sql = rg.wrapSqlStorage(host);
    expect(() => sql.exec("SELECT 1").toArray()).toThrow(/SQLITE_BUSY/);
  });
});

describe("Pass2 #5 ORDER BY JOIN filtering", () => {
  test("does not attach other-table ORDER BY cols onto preferred table", () => {
    const sql =
      "SELECT o.id FROM orders o JOIN items i ON o.id = i.oid WHERE o.status = ? ORDER BY i.sku, o.created_at";
    const [idx] = synthesizeIndexes(sql, "orders");
    expect(idx?.columns).toContain("status");
    expect(idx?.columns).toContain("created_at");
    expect(idx?.columns).not.toContain("sku");
  });
});

describe("Pass2 #6 withSession/exec only when present", () => {
  test("does not synthesize withSession/exec on plain D1-like objects", () => {
    const rg = createRowGuard();
    const host: D1Like = {
      prepare: (_query: string) => mockStmt(1),
      batch: async () => [],
    };
    const db = rg.wrapD1(host);
    expect("withSession" in db && typeof db.withSession === "function").toBe(false);
    expect("exec" in db && typeof db.exec === "function").toBe(false);
  });
});

describe("Pass2 #7 CLI VALUE_FLAGS + max-rows 0", () => {
  test("--sql value starting with -- is accepted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rowguard-"));
    const dbPath = join(dir, "t.sqlite");
    try {
      const seed = new Database(dbPath);
      seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t DEFAULT VALUES;");
      seed.close();
      const result =
        await $`bun run ${cli} xray --db ${dbPath} --sql ${"-- comment\nSELECT 1 AS x"}`
          .nothrow()
          .quiet();
      // After strip, leading comment leaves SELECT — should succeed (exit 0)
      // or fail assert if comment-only; our SQL includes SELECT.
      expect([0, 2]).toContain(result.exitCode);
      expect(result.stderr.toString()).not.toMatch(/missing value/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("--max-rows 0 exits 2 when any rows read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rowguard-"));
    const dbPath = join(dir, "t.sqlite");
    try {
      const seed = new Database(dbPath);
      seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t DEFAULT VALUES;");
      seed.close();
      const result =
        await $`bun run ${cli} xray --db ${dbPath} --sql ${"SELECT * FROM t"} --max-rows 0`
          .nothrow()
          .quiet();
      expect(result.exitCode).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("missing --sql value errors clearly", async () => {
    const result = await $`bun run ${cli} xray --db ./x.sqlite --sql`.nothrow().quiet();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString() + result.stdout.toString()).toMatch(/missing value/);
  });
});
