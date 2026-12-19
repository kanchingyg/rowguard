import { describe, expect, test } from "bun:test";
import {
  createRowGuard,
  RowGuardTripError,
  type D1Like,
  type D1PreparedStatementLike,
  type D1ResultLike,
  type SqlStorageCursorLike,
  type SqlStorageLike,
} from "../src/breaker.ts";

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
    async first(col?) {
      const row = rows[0] ?? null;
      if (row == null) return null;
      if (col) return row[col] as never;
      return row as never;
    },
    async raw(_opts?: { columnNames?: boolean }) {
      return rows.map((r) => Object.values(r)) as never;
    },
  };
  return stmt;
}

function mockD1(rowsRead: number): D1Like {
  return {
    prepare(sql: string) {
      void sql;
      return mockStmt(rowsRead);
    },
    async batch(statements) {
      return statements.map(() => ({
        success: true,
        meta: { rows_read: rowsRead },
        results: [],
      }));
    },
  };
}

function mockCursor(rowsRead: number, rows: Record<string, unknown>[]): SqlStorageCursorLike {
  let i = 0;
  const cursor: SqlStorageCursorLike = {
    get rowsRead() {
      return rowsRead;
    },
    get rowsWritten() {
      return 0;
    },
    get columnNames() {
      return rows[0] ? Object.keys(rows[0]) : [];
    },
    next() {
      if (i >= rows.length) return { done: true, value: undefined };
      return { done: false, value: rows[i++]! };
    },
    toArray() {
      return rows.slice();
    },
    one() {
      if (rows.length !== 1) throw new Error("expected one");
      return rows[0]!;
    },
    raw() {
      return (function* () {
        for (const r of rows) yield Object.values(r);
      })();
    },
    [Symbol.iterator]() {
      return {
        next: () => cursor.next(),
        [Symbol.iterator]() {
          return this;
        },
      };
    },
  };
  return cursor;
}

function mockSql(rowsRead: number, rows: Record<string, unknown>[] = [{ id: 1 }]): SqlStorageLike {
  return {
    exec(query: string, ...bindings: unknown[]) {
      void query;
      void bindings;
      return mockCursor(rowsRead, rows);
    },
  };
}

describe("createRowGuard D1", () => {
  test("allows queries under maxRowsPerQuery", async () => {
    const rg = createRowGuard({ maxRowsPerQuery: 100 });
    const db = rg.wrapD1(mockD1(50));
    const res = await db.prepare("SELECT 1").all();
    expect(res.meta?.rows_read).toBe(50);
    expect(rg.getRequestRowsRead()).toBe(50);
  });

  test("throws RowGuardTripError on per-query overrun", async () => {
    const trips: unknown[] = [];
    const rg = createRowGuard({
      maxRowsPerQuery: 10,
      onTrip: (info) => trips.push(info),
    });
    const db = rg.wrapD1(mockD1(500));
    await expect(db.prepare("SELECT * FROM t").all()).rejects.toBeInstanceOf(RowGuardTripError);
    expect(trips).toHaveLength(1);
  });

  test("warn mode does not throw", async () => {
    const rg = createRowGuard({ maxRowsPerQuery: 1, mode: "warn" });
    const db = rg.wrapD1(mockD1(100));
    const res = await db.prepare("SELECT 1").run();
    expect(res.meta?.rows_read).toBe(100);
  });

  test("accumulates request budget across queries", async () => {
    const rg = createRowGuard({ maxRowsPerRequest: 150 });
    const db = rg.wrapD1(mockD1(100));
    await db.prepare("a").all();
    await expect(db.prepare("b").all()).rejects.toBeInstanceOf(RowGuardTripError);
  });

  test("spent request budget refuses the next query before it runs (throw mode)", async () => {
    let calls = 0;
    const inner = mockD1(100);
    const counting: D1Like = {
      prepare(sql: string) {
        const st = inner.prepare(sql);
        return { ...st, bind: () => st, all: async () => (calls++, st.all()) };
      },
      async batch(statements) {
        calls++;
        return inner.batch(statements);
      },
    };
    const rg = createRowGuard({ maxRowsPerRequest: 150 });
    const db = rg.wrapD1(counting);
    await db.prepare("a").all();
    await expect(db.prepare("b").all()).rejects.toBeInstanceOf(RowGuardTripError);
    expect(calls).toBe(2);
    await expect(db.prepare("c").all()).rejects.toBeInstanceOf(RowGuardTripError);
    await expect(db.batch([db.prepare("d")])).rejects.toBeInstanceOf(RowGuardTripError);
    expect(calls).toBe(2); // c and d never reached D1
    expect(rg.getRequestRowsRead()).toBe(200);
  });

  test("refusals do not re-fire onTrip, and D1 exec() is gated but not counted", async () => {
    let execs = 0;
    const trips: string[] = [];
    const inner: D1Like = {
      ...mockD1(100),
      async exec() {
        execs++;
        return { count: 1 };
      },
    };
    const rg = createRowGuard({ maxRowsPerRequest: 150, onTrip: (i) => trips.push(i.scope) });
    const db = rg.wrapD1(inner);
    await db.exec!("PRAGMA user_version");
    await db.prepare("a").all();
    await expect(db.prepare("b").all()).rejects.toBeInstanceOf(RowGuardTripError);
    expect(trips).toEqual(["request"]);
    await expect(db.prepare("c").all()).rejects.toBeInstanceOf(RowGuardTripError);
    await expect(db.exec!("DELETE FROM t")).rejects.toBeInstanceOf(RowGuardTripError);
    expect(trips).toEqual(["request"]);
    expect(execs).toBe(1);
    expect(rg.getRequestRowsRead()).toBe(200);
  });

  test("warn mode keeps running queries after the request budget is spent", async () => {
    const rg = createRowGuard({ maxRowsPerRequest: 150, mode: "warn" });
    const db = rg.wrapD1(mockD1(100));
    for (const q of ["a", "b", "c"]) await db.prepare(q).all();
    expect(rg.getRequestRowsRead()).toBe(300);
  });

  test("resetRequest clears accumulator", async () => {
    const rg = createRowGuard({ maxRowsPerRequest: 150 });
    const db = rg.wrapD1(mockD1(100));
    await db.prepare("a").all();
    rg.resetRequest();
    await db.prepare("b").all();
    expect(rg.getRequestRowsRead()).toBe(100);
  });

  test("first() observes rows via run()", async () => {
    const rg = createRowGuard({ maxRowsPerQuery: 10 });
    const db = rg.wrapD1(mockD1(5));
    const row = await db.prepare("SELECT id FROM t").first();
    expect(row).toEqual({ id: 1 });
    expect(rg.getRequestRowsRead()).toBe(5);
  });

  test("batch observes each statement", async () => {
    const rg = createRowGuard({ maxRowsPerRequest: 250 });
    const db = rg.wrapD1(mockD1(100));
    await db.batch([db.prepare("a"), db.prepare("b")]);
    expect(rg.getRequestRowsRead()).toBe(200);
  });

  // #1 — Proxy must bind host methods to the real target (private fields / internal slots).
  test("proxyHost binds methods so private-field hosts do not Illegal invocation", () => {
    class HostDb {
      #token = 42;
      prepare(sql: string) {
        void sql;
        return mockStmt(1);
      }
      async batch(statements: D1PreparedStatementLike[]) {
        return statements.map(() => ({
          success: true,
          meta: { rows_read: 1 },
          results: [],
        }));
      }
      dump() {
        return this.#token;
      }
      withSession() {
        return this;
      }
    }
    const rg = createRowGuard();
    const host = new HostDb();
    const wrapped = rg.wrapD1(host as unknown as D1Like & HostDb);
    expect((wrapped as unknown as HostDb).dump()).toBe(42);
  });

  // RT#1 — withSession returns a wrapped DB; exec passes through unbound.
  test("withSession wraps the session DB", async () => {
    class SessionDb implements D1Like {
      prepare(sql: string) {
        return mockStmt(80, [{ id: 1 }]);
      }
      async batch() {
        return [];
      }
      withSession() {
        return this;
      }
    }
    const root: D1Like = {
      prepare: (sql) => mockStmt(1),
      batch: async () => [],
      withSession: () => new SessionDb(),
    };
    const rg = createRowGuard({ maxRowsPerQuery: 10 });
    const db = rg.wrapD1(root);
    const session = db.withSession!();
    await expect(session.prepare("SELECT 1").all()).rejects.toBeInstanceOf(RowGuardTripError);
  });

  test("exec passes through without faking meta.rows_read", async () => {
    const rg = createRowGuard({ maxRowsPerQuery: 5 });
    let calledWith: string | undefined;
    const host: D1Like = {
      prepare: (sql) => mockStmt(1),
      batch: async () => [],
      // Legacy D1 shape: { count, duration } — no meta.rows_read.
      exec: async (query: string) => {
        calledWith = query;
        return { count: 1, duration: 0.12 };
      },
    };
    const db = rg.wrapD1(host);
    const res = await db.exec!("DELETE FROM big");
    expect(calledWith).toBe("DELETE FROM big");
    expect(res).toEqual({ count: 1, duration: 0.12 });
    expect(rg.getRequestRowsRead()).toBe(0);
  });

  // RT#7 — first(colName) throws when column missing.
  test("first(colName) throws when column missing", async () => {
    const rg = createRowGuard();
    const db = rg.wrapD1(mockD1(1));
    await expect(db.prepare("SELECT id FROM t").first("missing")).rejects.toThrow(
      /No such column/,
    );
  });

  // RT#8 — config validation + onTrip throw cannot defeat breaker.
  test("rejects invalid maxRows config", () => {
    expect(() => createRowGuard({ maxRowsPerQuery: Number.NaN })).toThrow(RangeError);
    expect(() => createRowGuard({ maxRowsPerRequest: -1 })).toThrow(RangeError);
  });

  test("onTrip throw does not suppress RowGuardTripError", async () => {
    const rg = createRowGuard({
      maxRowsPerQuery: 1,
      onTrip: () => {
        throw new Error("telemetry down");
      },
    });
    const db = rg.wrapD1(mockD1(50));
    await expect(db.prepare("SELECT 1").all()).rejects.toBeInstanceOf(RowGuardTripError);
  });

  // #9 — batch accumulates all rows_read before trip and keeps sql.
  test("batch accumulates all rows before trip and preserves sql", async () => {
    const trips: { scope: string; rowsRead: number; sql?: string; requestRowsRead: number }[] = [];
    const rg = createRowGuard({
      maxRowsPerQuery: 50,
      onTrip: (info) => trips.push(info),
    });
    const db = rg.wrapD1(mockD1(100));
    await expect(
      db.batch([db.prepare("SELECT a"), db.prepare("SELECT b")]),
    ).rejects.toBeInstanceOf(RowGuardTripError);
    expect(rg.getRequestRowsRead()).toBe(200);
    expect(trips[0]?.sql).toBe("SELECT a");
    expect(trips[0]?.rowsRead).toBe(100);
  });

  test("batch request trip names the statement that crossed the limit", async () => {
    const trips: { scope: string; sql?: string; rowsRead: number }[] = [];
    const rg = createRowGuard({ maxRowsPerRequest: 250, onTrip: (info) => trips.push(info) });
    const db = rg.wrapD1(mockD1(100));
    await expect(
      db.batch([db.prepare("SELECT a"), db.prepare("SELECT b"), db.prepare("SELECT c"), db.prepare("SELECT d")]),
    ).rejects.toBeInstanceOf(RowGuardTripError);
    expect(trips).toHaveLength(1);
    expect(trips[0]?.scope).toBe("request");
    expect(trips[0]?.sql).toBe("SELECT c");
    expect(trips[0]?.rowsRead).toBe(400);
  });

  // #10 — raw({ columnNames: true }) on empty results returns [].
  test("raw({ columnNames: true }) returns [] on empty results", async () => {
    const rg = createRowGuard();
    const empty: D1Like = {
      prepare(sql: string) {
        void sql;
        return mockStmt(0, []);
      },
      async batch() {
        return [];
      },
    };
    const db = rg.wrapD1(empty);
    const raw = await db.prepare("SELECT 1 WHERE 0").raw({ columnNames: true });
    expect(raw).toEqual([]);
  });
});

describe("createRowGuard SqlStorage", () => {
  test("observes rowsRead after toArray()", () => {
    const rg = createRowGuard({ maxRowsPerQuery: 10 });
    const sql = rg.wrapSqlStorage(mockSql(3, [{ a: 1 }, { a: 2 }, { a: 3 }]));
    const rows = sql.exec("SELECT * FROM t").toArray();
    expect(rows).toHaveLength(3);
    expect(rg.getRequestRowsRead()).toBe(3);
  });

  test("trips when cursor rowsRead exceeds max", () => {
    const rg = createRowGuard({ maxRowsPerQuery: 2 });
    const sql = rg.wrapSqlStorage(mockSql(50));
    expect(() => sql.exec("SELECT * FROM t").toArray()).toThrow(RowGuardTripError);
  });

  // #1 — SqlStorage host methods (e.g. databaseSize getter/method) stay bound.
  test("proxyHost preserves SqlStorage host methods", () => {
    class HostSql {
      #size = 99;
      exec(query: string, ...bindings: unknown[]) {
        void query;
        void bindings;
        return mockCursor(1, [{ id: 1 }]);
      }
      databaseSize() {
        return this.#size;
      }
    }
    const rg = createRowGuard();
    const wrapped = rg.wrapSqlStorage(new HostSql() as unknown as SqlStorageLike & HostSql);
    expect((wrapped as unknown as HostSql).databaseSize()).toBe(99);
  });

  // #2 — early break / one() throw still settle rowsRead.
  test("settle on early for-of break", () => {
    const rg = createRowGuard({ maxRowsPerQuery: 1000 });
    const sql = rg.wrapSqlStorage(mockSql(40, [{ a: 1 }, { a: 2 }, { a: 3 }]));
    for (const _row of sql.exec("SELECT * FROM t")) break;
    expect(rg.getRequestRowsRead()).toBe(40);
  });

  test("settle on early for-of break trips when over max", () => {
    const rg = createRowGuard({ maxRowsPerQuery: 5 });
    const sql = rg.wrapSqlStorage(mockSql(40, [{ a: 1 }, { a: 2 }]));
    expect(() => {
      for (const _row of sql.exec("SELECT * FROM t")) break;
    }).toThrow(RowGuardTripError);
  });

  test("settle on one() throw", () => {
    const rg = createRowGuard({ maxRowsPerQuery: 1000 });
    const sql = rg.wrapSqlStorage(mockSql(77, [{ a: 1 }, { a: 2 }]));
    expect(() => sql.exec("SELECT * FROM t").one()).toThrow("expected one");
    expect(rg.getRequestRowsRead()).toBe(77);
  });

  test("settle on raw() early break", () => {
    const rg = createRowGuard({ maxRowsPerQuery: 1000 });
    const sql = rg.wrapSqlStorage(mockSql(12, [{ a: 1 }, { a: 2 }]));
    for (const _row of sql.exec("SELECT * FROM t").raw()) break;
    expect(rg.getRequestRowsRead()).toBe(12);
  });

  // RT#2 — unconsumed cursor still syncs rowsRead (e.g. DELETE).
  test("unconsumed exec cursor still counts rowsRead", () => {
    const rg = createRowGuard({ maxRowsPerQuery: 1000 });
    const sql = rg.wrapSqlStorage(mockSql(55, []));
    sql.exec("DELETE FROM big");
    expect(rg.getRequestRowsRead()).toBe(55);
  });

  test("spent request budget refuses the next exec before it runs", () => {
    let calls = 0;
    const inner = mockSql(100, []);
    const rg = createRowGuard({ maxRowsPerRequest: 150 });
    const sql = rg.wrapSqlStorage({ exec: (q: string) => (calls++, inner.exec(q)) });
    sql.exec("a");
    expect(() => sql.exec("b")).toThrow(RowGuardTripError);
    expect(() => sql.exec("c")).toThrow(RowGuardTripError);
    expect(calls).toBe(2);
  });

  test("unconsumed exec trips when over max", () => {
    const rg = createRowGuard({ maxRowsPerQuery: 10 });
    const sql = rg.wrapSqlStorage(mockSql(55, []));
    expect(() => sql.exec("DELETE FROM big")).toThrow(RowGuardTripError);
  });
});
