# rowguard

Cloudflare **D1** and **Durable Objects SQLite** row-read cost X-ray, verified `CREATE INDEX` synthesizer, and **&lt;2 KB** zero-dependency synchronous runtime circuit breaker.

Library + CLI. Not a web app.

## What it does today (v0.1.0)

1. **X-ray** — parse `EXPLAIN QUERY PLAN`, flag `SCAN` vs `SEARCH`, unindexed `WHERE` / `ORDER BY`, and `SELECT *` without `LIMIT`. Report **measured** `rows_read` from the live local DB (table `COUNT(*)` on scans). Report **parametric** `est_usd` separately (`$0.001` / 1M rows read, Workers Paid marginal rate).
2. **Index synth + verify** — propose `CREATE INDEX`, apply it, re-run the query, prove the measured `rows_read` drop.
3. **Runtime breaker** (`rowguard/breaker`) — wrap D1 statements and DO `SqlStorage.exec`, enforce `maxRowsPerQuery` / `maxRowsPerRequest`, `throw` or `warn`, structured `onTrip` / `RowGuardTripError`.

## What it is built to do

Stop silent full-table scans from turning into surprise D1 / DO SQLite invoices. Workers Paid spend limits do not cap `rows_read`. This package gives you **proof before deploy** (CLI) and **tripwires in the isolate** (breaker) — not a global account kill switch.

## Architecture

```mermaid
flowchart LR
  subgraph offline [Local / CI]
    CLI[rowguard CLI]
    XRAY[xray + index-synth]
    SQLITE[(local SQLite)]
    CLI --> XRAY --> SQLITE
  end
  subgraph runtime [Worker isolate]
    APP[Your Worker / DO]
    BR[rowguard/breaker]
    D1[(D1)]
    DO[(DO SQLite)]
    APP --> BR --> D1
    APP --> BR --> DO
  end
  XRAY -->|"verified CREATE INDEX"| APP
```

```
                 ┌─────────────────────────────────────┐
  SQL + DB  ──►  │  xray (EXPLAIN + measured rows_read) │──► findings
                 │  index-synth (CREATE INDEX)          │──► verified delta
                 │  est_usd (parametric only)           │
                 └─────────────────────────────────────┘

  Worker ──► createRowGuard().wrapD1(env.DB) / wrapSqlStorage(ctx.storage.sql)
               │
               ├─ per-query rows_read from meta / cursor
               └─ per-request accumulator (isolate-local)
```

## Install

```bash
bun add rowguard
# or
npm install rowguard
```

## 1-command demo

```bash
bun run demo
# or
bun run src/cli.ts demo --rows 1000000
```

Example shape of output (row counts scale with `--rows`):

```
rowguard demo — seeding orders with 100,000 rows…
query: SELECT id, user_id, status, amount_cents FROM orders WHERE user_id = ? AND status = ? ORDER BY created_at DESC

── before (unindexed) ──
  plan: SCAN orders
  plan: USE TEMP B-TREE FOR ORDER BY
  measured rows_read: 100,000
  result_rows:        100
  est_usd (parametric, this query): $0.000100

── synthesize + verify ──
  CREATE INDEX IF NOT EXISTS "idx_orders_user_id_status_created_at" ON "orders" (...)

── after (indexed) ──
  plan: SEARCH orders USING INDEX ...
  measured rows_read: 100
  rows_read reduction: 99.90%
  verified: yes
OK — index cut measured rows_read by >99%.
```

## Runtime breaker quickstart

### D1

```ts
import { createRowGuard, RowGuardTripError } from "rowguard/breaker";

export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    // Per-request instance — avoids concurrent-request races on requestRows.
    // resetRequest() is single-flight / test-only; do not share one guard across fetches.
    const rg = createRowGuard({
      maxRowsPerQuery: 10_000,
      maxRowsPerRequest: 50_000,
      mode: "throw", // or "warn"
      onTrip: (info) => console.error("rowguard", info),
    });
    const db = rg.wrapD1(env.DB);
    try {
      const { results } = await db
        .prepare("SELECT id FROM orders WHERE user_id = ?")
        .bind(7)
        .all();
      return Response.json(results);
    } catch (err) {
      if (err instanceof RowGuardTripError) {
        return Response.json({ error: err.message, scope: err.scope }, { status: 429 });
      }
      throw err;
    }
  },
};
```

### Durable Objects SQLite

```ts
import { createRowGuard } from "rowguard/breaker";

// Prefer createRowGuard() in the request/alarm path (not a module singleton).
const rg = createRowGuard({ maxRowsPerQuery: 5_000 });
const sql = rg.wrapSqlStorage(this.ctx.storage.sql);
const rows = sql.exec("SELECT * FROM messages WHERE room_id = ?", roomId).toArray();
// rowsRead inspected when the cursor is consumed (including early break / one() throw)
```

**Scope:** per-query / per-request / per-isolate. Not an account spend cap.

## CLI

```bash
rowguard demo [--rows N] [--user-id N] [--status paid|pending]
rowguard xray --db ./app.sqlite --sql 'SELECT ...' [--param V ...] \
  [--fail-on-scan] [--max-rows N]
```

`--fail-on-scan` / `--max-rows` exit with code **2** when the gate trips (CI-friendly). Missing `--db` paths exit **1** without creating empty files.

## Honest limitations

- Local X-ray measures scan cost via live `COUNT(*)` / result cardinality — it mirrors D1’s “rows examined” idea but is not byte-identical to Cloudflare’s internal counter.
- **SEARCH + residual filters:** when the planner uses an index for some `WHERE` columns but other predicates remain unindexed, `rows_read` is marked `rows_read_is_lower_bound: true` (index probe / result cardinality), not full residual cost. See finding `RESIDUAL_FILTER`.
- **SEARCH + fewer result rows:** joins, sorted `LIMIT`, `OFFSET`, `DISTINCT` and aggregates read more index rows than they return. `rows_read` is marked as a lower bound here too. See finding `PARTIAL_COUNT`.
- `est_usd` ignores included monthly allotments unless you opt into `beyondIncluded` in `pricing.ts` helpers.
- Breaker `first()` / `raw()` are implemented via paths that expose `meta.rows_read` (run/all under the hood) so trips stay honest.
- **`raw()` duplicate columns:** column order follows `Object.keys(row)`; duplicate SQL column names are not preserved — prefer `.all()` when names may collide.
- `first(colName)` throws if the column is missing (Cloudflare D1 semantics).
- **`D1Database.exec()`:** Cloudflare’s legacy `exec()` returns `{ count, duration }` with no `meta.rows_read`, so it is **unmeasured** by D1. The breaker passes `exec` through unbound to measurement — prefer `prepare()` / `batch()` when you need row-read trips.
- `verifyIndex` uses a `SAVEPOINT` and rolls back the index unless `{ keepIndex: true }`.
- No Vitest/Miniflare binding suite yet; no npm/JSR release automation yet (see `AGENTS.md`).

## flaregate

```ts
import { flaregateHook } from "rowguard/flaregate";
// infectedFiles(changed) → test targets; testCommands() → typecheck/test/build
```

## License

**MIT** (package default).  
`rowguard/breaker` is dual-licensed **MIT OR Apache-2.0** — see `LICENSE` and `LICENSE-APACHE`.

## Docs for agents

- [`AGENTS.md`](./AGENTS.md) — layout, commands, invariants, deferred work  
- [`ETHOS.md`](./ETHOS.md) — why it exists and the quality bar
