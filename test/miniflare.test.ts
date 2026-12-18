/**
 * The built breaker (dist/breaker.min.js) running inside workerd against real
 * D1 and Durable Object SQLite bindings, via Miniflare. Mocks elsewhere cover
 * edge cases; this proves the meta.rows_read / cursor.rowsRead contract.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

const breaker = readFileSync(new URL("../dist/breaker.min.js", import.meta.url), "utf8");

const worker = `
import { createRowGuard, RowGuardTripError } from "./breaker.mjs";
import { DurableObject } from "cloudflare:workers";

const trip = (e) => e instanceof RowGuardTripError ? { tripped: true, scope: e.scope, rowsRead: e.rowsRead, limit: e.limit } : { error: String(e) };

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS msgs (id INTEGER PRIMARY KEY, room INTEGER, body TEXT)");
    if (ctx.storage.sql.exec("SELECT count(*) AS n FROM msgs").one().n === 0) {
      for (let i = 0; i < 500; i++) ctx.storage.sql.exec("INSERT INTO msgs (room, body) VALUES (?, ?)", i % 10, "x");
    }
  }
  async fetch(req) {
    const max = Number(new URL(req.url).searchParams.get("max"));
    const rg = createRowGuard({ maxRowsPerQuery: max });
    const sql = rg.wrapSqlStorage(this.ctx.storage.sql);
    try {
      const rows = sql.exec("SELECT id FROM msgs WHERE room = ?", 3).toArray();
      return Response.json({ rows: rows.length, read: rg.getRequestRowsRead() });
    } catch (e) { return Response.json(trip(e)); }
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/do") return env.ROOM.get(env.ROOM.idFromName("r")).fetch(req);
    if (url.pathname === "/gate") {
      const rg = createRowGuard({ maxRowsPerRequest: 1500 });
      const db = rg.wrapD1(env.DB);
      const out = [];
      for (let i = 0; i < 3; i++) {
        try { await db.prepare("SELECT id FROM orders WHERE user_id = ?").bind(i).all(); out.push("ok"); }
        catch (e) { out.push(trip(e).scope ?? "error"); }
      }
      return Response.json({ out, read: rg.getRequestRowsRead() });
    }
    const max = Number(url.searchParams.get("max"));
    const rg = createRowGuard({ maxRowsPerQuery: max, maxRowsPerRequest: max });
    const db = rg.wrapD1(env.DB);
    try {
      const { results } = await db.prepare("SELECT id FROM orders WHERE user_id = ?").bind(7).all();
      const first = await db.prepare("SELECT id FROM orders WHERE id = ?").bind(1).first();
      return Response.json({ rows: results.length, first: first?.id ?? null, read: rg.getRequestRowsRead() });
    } catch (e) { return Response.json(trip(e)); }
  },
};
`;

let mf: Miniflare;

beforeAll(async () => {
  mf = new Miniflare({
    modules: [
      { type: "ESModule", path: "worker.mjs", contents: worker },
      { type: "ESModule", path: "breaker.mjs", contents: breaker },
    ],
    compatibilityDate: "2025-09-01",
    d1Databases: ["DB"],
    durableObjects: { ROOM: { className: "Room", useSQLite: true } },
  });
  const db = await mf.getD1Database("DB");
  await db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER)");
  await db.batch(Array.from({ length: 10 }, (_, b) =>
    db.prepare(`INSERT INTO orders (user_id) SELECT value % 100 FROM json_each(?)`).bind(JSON.stringify(Array.from({ length: 100 }, (_, i) => b * 100 + i))),
  ));
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
});

const get = async (path: string) => (await (await mf.dispatchFetch(`http://x${path}`)).json()) as Record<string, unknown>;

describe("breaker in workerd (Miniflare)", () => {
  test("D1: unindexed filter reads the whole table and trips; real meta.rows_read is used", async () => {
    expect(await get("/d1?max=100000")).toEqual({ rows: 10, first: 1, read: 1001 });
    expect(await get("/d1?max=500")).toEqual({ tripped: true, scope: "query", rowsRead: 1000, limit: 500 });
  });

  test("D1: once the request budget is spent, the next query is refused before it reads", async () => {
    // 1st reads 1000 (ok), 2nd reaches 2000 > 1500 (trips after reading), 3rd never runs.
    expect(await get("/gate")).toEqual({ out: ["ok", "request", "request"], read: 2000 });
  });

  test("DO SQLite: cursor.rowsRead drives the trip", async () => {
    expect(await get("/do?max=100000")).toMatchObject({ rows: 50, read: 500 });
    expect(await get("/do?max=100")).toEqual({ tripped: true, scope: "query", rowsRead: 500, limit: 100 });
  });
});
