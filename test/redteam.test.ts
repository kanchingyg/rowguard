import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  assertIndexDdl,
  buildIndexName,
  extractPrimaryTable,
  synthesizeIndexes,
  verifyIndex,
} from "../src/index-synth.ts";
import { openSqlite } from "../src/sqlite.ts";
import {
  extractTableAliases,
  hasLeadingWildcardLike,
  hasOrWhere,
  xrayQuery,
} from "../src/xray.ts";

const cli = `${import.meta.dir}/../src/cli.ts`;

describe("RT#3 alias + subquery safety", () => {
  test("FROM orders AS o does not crash COUNT(*)", async () => {
    const db = await openSqlite(":memory:");
    db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT)`);
    db.exec(`INSERT INTO orders (status) VALUES ('a'), ('b'), ('c')`);
    const result = xrayQuery(db, "SELECT o.id FROM orders AS o WHERE o.status = ?", ["a"]);
    expect(result.rows_read).toBe(3);
    expect(result.findings.some((f) => f.code === "SKIPPED_RELATION")).toBe(false);
    db.close();
  });

  test("subquery alias is skipped with warning, not crash", async () => {
    const db = await openSqlite(":memory:");
    db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, n INTEGER)`);
    for (let i = 0; i < 10; i++) db.exec(`INSERT INTO orders (n) VALUES (${i})`);
    const result = xrayQuery(
      db,
      "SELECT * FROM (SELECT id FROM orders) sub WHERE sub.id = 1",
    );
    // Should not throw; may skip subquery relation.
    expect(result.result_rows).toBeGreaterThanOrEqual(0);
    db.close();
  });

  test("extractTableAliases maps AS aliases", () => {
    const map = extractTableAliases("SELECT * FROM orders AS o JOIN items i ON o.id = i.oid");
    expect(map.get("o")).toBe("orders");
    expect(map.get("i")).toBe("items");
  });
});

describe("RT#4 residual SEARCH filter", () => {
  test("marks rows_read as lower bound when residual WHERE remains", async () => {
    const db = await openSqlite(":memory:");
    db.exec(`
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL,
        amount INTEGER NOT NULL
      );
      CREATE INDEX idx_orders_status ON orders(status);
    `);
    db.exec("BEGIN");
    for (let i = 0; i < 200; i++) {
      db.prepare("INSERT INTO orders (status, amount) VALUES (?, ?)").run(
        i % 2 === 0 ? "paid" : "pending",
        i,
      );
    }
    db.exec("COMMIT");

    const result = xrayQuery(
      db,
      "SELECT id FROM orders WHERE status = ? AND amount = ?",
      ["paid", 999999],
    );
    expect(result.plan.some((p) => p.kind === "SEARCH")).toBe(true);
    expect(result.findings.some((f) => f.code === "RESIDUAL_FILTER")).toBe(true);
    expect(result.rows_read_is_lower_bound).toBe(true);
    db.close();
  });
});

describe("RT#5 synthesizeIndexes hardening", () => {
  test("extractPrimaryTable strips schema prefix", () => {
    expect(extractPrimaryTable("SELECT * FROM main.orders WHERE id = 1")).toBe("orders");
  });

  test("quotes name/table and hashes long names", () => {
    const cols = Array.from({ length: 20 }, (_, i) => `column_${i}_name`);
    const name = buildIndexName("orders", cols);
    expect(name.length).toBeLessThanOrEqual(60);
    expect(name).toMatch(/_/);
    const [idx] = synthesizeIndexes(
      `SELECT id FROM orders WHERE ${cols.map((c) => `${c} = ?`).join(" AND ")}`,
    );
    expect(idx?.sql).toMatch(/CREATE INDEX IF NOT EXISTS "/);
    expect(idx?.sql).toContain('ON "orders"');
  });

  test("JOIN does not put table B columns on table A", () => {
    const sql =
      "SELECT o.id FROM orders o JOIN items i ON o.id = i.oid WHERE o.status = ? AND i.sku = ?";
    const idxs = synthesizeIndexes(sql, "orders");
    expect(idxs[0]?.columns).toContain("status");
    expect(idxs[0]?.columns).not.toContain("sku");
  });

  test("skips leading-wildcard LIKE and OR predicates", () => {
    expect(hasLeadingWildcardLike("SELECT * FROM t WHERE name LIKE '%x'")).toBe(true);
    expect(hasOrWhere("SELECT * FROM t WHERE a = 1 OR b = 2")).toBe(true);
    expect(synthesizeIndexes("SELECT * FROM t WHERE name LIKE '%x'")).toEqual([]);
    expect(synthesizeIndexes("SELECT * FROM t WHERE a = 1 OR b = 2")).toEqual([]);
  });
});

describe("RT#6 verifyIndex SAVEPOINT + DDL validation", () => {
  test("assertIndexDdl rejects non-index / multi-statement", () => {
    expect(() => assertIndexDdl("DROP TABLE orders")).toThrow(/CREATE/);
    expect(() => assertIndexDdl("CREATE INDEX i ON t(a); DROP TABLE t")).toThrow(/;/);
  });

  test("verifyIndex rolls back index by default", async () => {
    const db = await openSqlite(":memory:");
    db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, status TEXT)`);
    for (let i = 0; i < 100; i++) {
      db.prepare("INSERT INTO orders (user_id, status) VALUES (?, ?)").run(i % 10, "paid");
    }
    const sql = "SELECT id FROM orders WHERE user_id = ? AND status = ?";
    const report = verifyIndex(db, sql, [1, "paid"]);
    expect(report.verified).toBe(true);
    const left = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_orders%'`)
      .all();
    expect(left).toHaveLength(0);
    db.close();
  });

  test("verifyIndex keepIndex: true retains index", async () => {
    const db = await openSqlite(":memory:");
    db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, status TEXT)`);
    for (let i = 0; i < 100; i++) {
      db.prepare("INSERT INTO orders (user_id, status) VALUES (?, ?)").run(i % 10, "paid");
    }
    const sql = "SELECT id FROM orders WHERE user_id = ? AND status = ?";
    verifyIndex(db, sql, [1, "paid"], undefined, { keepIndex: true });
    const left = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_orders%'`)
      .all();
    expect(left.length).toBeGreaterThan(0);
    db.close();
  });
});

describe("RT#9 CLI xray safety + CI gates", () => {
  test("missing db path exits 1 without creating file", async () => {
    const missing = join(tmpdir(), `rowguard-missing-${Date.now()}.sqlite`);
    const result =
      await $`bun run ${cli} xray --db ${missing} --sql ${"SELECT 1"}`.nothrow().quiet();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString() + result.stdout.toString()).toMatch(/not found/);
  });

  test("--fail-on-scan exits 2", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rowguard-"));
    const dbPath = join(dir, "t.sqlite");
    try {
      const seed = new Database(dbPath);
      seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)");
      for (let i = 0; i < 20; i++) seed.prepare("INSERT INTO t (n) VALUES (?)").run(i);
      seed.close();
      const result =
        await $`bun run ${cli} xray --db ${dbPath} --sql ${"SELECT * FROM t WHERE n = 1"} --fail-on-scan`
          .nothrow()
          .quiet();
      expect(result.exitCode).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("--max-rows exits 2 when exceeded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rowguard-"));
    const dbPath = join(dir, "t.sqlite");
    try {
      const seed = new Database(dbPath);
      seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)");
      for (let i = 0; i < 50; i++) seed.prepare("INSERT INTO t (n) VALUES (?)").run(i);
      seed.close();
      const result =
        await $`bun run ${cli} xray --db ${dbPath} --sql ${"SELECT * FROM t"} --max-rows 10`
          .nothrow()
          .quiet();
      expect(result.exitCode).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("RT#10 flaregate + ETHOS", () => {
  test("sqlite.ts and pricing.test.ts are mapped", async () => {
    const { flaregateHook } = await import("../src/flaregate-hook.ts");
    expect(flaregateHook.infectedFiles(["src/sqlite.ts"])).toContain("src/sqlite.ts");
    expect(flaregateHook.infectedFiles(["src/pricing.ts"])).toContain("test/pricing.test.ts");
  });

  test("ETHOS.md cites Billflare URL and 2026-12", async () => {
    const ethos = await Bun.file(`${import.meta.dir}/../ETHOS.md`).text();
    expect(ethos).toContain("https://billflare.dev");
    expect(ethos).toContain("2026-12");
  });
});
