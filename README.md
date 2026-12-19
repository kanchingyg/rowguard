# rowguard

Cloudflare **D1** and **Durable Objects SQLite** row-read cost X-ray, verified `CREATE INDEX` synthesizer, **&lt;2 KB** zero-dependency synchronous runtime circuit breaker, and a D1 analytics watch that flags the statements and databases behind a row-read bill.

Library + CLI. Not a web app.

## What it does today (v0.1.0)

1. **X-ray** — parse `EXPLAIN QUERY PLAN`, flag `SCAN` vs `SEARCH`, unindexed `WHERE` / `ORDER BY`, and `SELECT *` without `LIMIT`. Report **measured** `rows_read` from the live local DB (table `COUNT(*)` on scans). Report **parametric** `est_usd` separately (`$0.001` / 1M rows read, Workers Paid marginal rate).
2. **Index synth + verify** — propose `CREATE INDEX`, apply it, re-run the query, prove the measured `rows_read` drop.
3. **Runtime breaker** (`rowguard/breaker`) — wrap D1 statements and DO `SqlStorage.exec`, enforce `maxRowsPerQuery` / `maxRowsPerRequest`, `throw` or `warn`, structured `onTrip` / `RowGuardTripError`. Once a request budget is spent, later queries are refused before they run. Tested in workerd against real D1 and DO SQLite (Miniflare).
4. **Watch** (`rowguard watch`) — read rows read per statement and per database from Cloudflare's D1 analytics (GraphQL API), compare them with thresholds, print or post an alert, exit **2** when anything crosses. Works across every Worker and isolate on the account, which the breaker cannot see. With `--xray-db` it X-rays each flagged statement on a local copy and proposes an index.

## What it is built to do

Stop silent full-table scans from turning into surprise D1 / DO SQLite invoices. Cloudflare's spending limits (Nov 2026) cover Workers and Durable Objects (including DO SQLite rows read), but **not D1**, and they block every app on the account with a lag. This package gives you **proof before deploy** (CLI), **tripwires in the isolate** (breaker) and an **account-wide look at what is reading the most** (watch) — not a global account kill switch.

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
  subgraph account [Cloudflare account]
    GQL[(D1 GraphQL analytics)]
    WATCH[rowguard watch]
    WATCH --> GQL
  end
  XRAY -->|"verified CREATE INDEX"| APP
  D1 -.->|"rows read, minutes later"| GQL
  WATCH -->|"alert / exit 2"| XRAY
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

Not on npm or JSR yet. **Do not run `npm install rowguard`**: that npm name belongs to an unrelated package (a Postgres row-level-security DSL). Install from GitHub; `dist/` is committed, so no build step runs:

```bash
bun add git+https://github.com/kanchingyg/rowguard.git
# or
npm install git+https://github.com/kanchingyg/rowguard.git
```

The package name inside `package.json` is `rowguard`, so imports stay `rowguard` and `rowguard/breaker`.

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

**When it trips.** `rows_read` is only known after a query finishes, so the query that crosses a limit has already been read and billed; the trip stops what comes *after* it. In `throw` mode, once `maxRowsPerRequest` is spent every later query on that guard is refused **before** it runs (even if your code catches the error). `warn` mode never blocks.

## CLI

```bash
rowguard demo [--rows N] [--user-id N] [--status paid|pending]
rowguard xray --db ./app.sqlite --sql 'SELECT ...' [--param V ...] \
  [--fail-on-scan] [--max-rows N]
rowguard watch [--since 24h] [--max-rows-per-run N] ...   # see "Watch D1 analytics"
```

`--fail-on-scan` / `--max-rows` exit with code **2** when the gate trips (CI-friendly). Missing `--db` paths exit **1** without creating empty files.

## Watch D1 analytics

```bash
export CLOUDFLARE_API_TOKEN=…        # needs Account Analytics Read
export CLOUDFLARE_ACCOUNT_ID=…
rowguard watch --since 24h \
  [--database ID] [--limit 50] \
  [--max-rows-per-run 100000] [--max-read-ratio 1000] \
  [--max-rows-per-query N] [--max-rows-per-db N] \
  [--webhook https://hooks.slack.com/…] [--json] [--xray-db ./copy.sqlite]
```

| Threshold | Fires when | Default |
|-----------|-----------|---------|
| `--max-rows-per-run` | a statement reads more rows per execution on average (full scans) | 100,000 |
| `--max-read-ratio` | a statement reads more rows per row returned (missing index on a filter); skipped under 10,000 rows read | 1,000 |
| `--max-rows-per-query` | one statement's rows read in the window | off |
| `--max-rows-per-db` | one database's rows read in the window | off |

Exit **2** when any threshold is crossed (so a cron or CI step fails), **1** on errors. With `--webhook` (https only) the alert is posted as `{ text, content, findings }`: `text` for Slack, `content` for Discord, `findings` for anything else. The token is read only from the environment so it stays out of shell history.

**From alert to fix:** `--xray-db PATH` X-rays each flagged statement on a local SQLite copy of the database (for example `wrangler d1 export` loaded into SQLite) and prints its plan and a candidate `CREATE INDEX`. Cloudflare does not keep bound parameters, so placeholders are bound to NULL: the plan is real for that schema, `rows_read` is the copy's, and the index is unverified until you run `verifyIndex()` or `rowguard xray --param …` with real values.

```
- SELECT id, amount_cents FROM orders WHERE user_id = ? AND status = ? ORDER BY created_at DESC
    plan: SCAN orders
    plan: USE TEMP B-TREE FOR ORDER BY
    measured rows_read (local): 5000
    candidate (unverified): CREATE INDEX IF NOT EXISTS "idx_orders_user_id_status_created_at" ON "orders" ("user_id", "status", "created_at")
```

Statement figures come from `d1QueriesAdaptiveGroups`; database totals from `d1AnalyticsAdaptiveGroups` (the same datasets as `wrangler d1 insights` and the dashboard). Bound parameters are not captured by Cloudflare, so statements group by SQL text.

From a Worker on a cron trigger (the module uses only `fetch`):

```ts
import { evaluateD1Usage, fetchD1Usage, sendWatchAlert } from "rowguard/watch";

export default {
  async scheduled(_event: ScheduledController, env: { CF_API_TOKEN: string; CF_ACCOUNT_ID: string; ALERT_WEBHOOK: string }) {
    const until = new Date();
    const since = new Date(until.getTime() - 6 * 3_600_000);
    const usage = await fetchD1Usage({ accountId: env.CF_ACCOUNT_ID, apiToken: env.CF_API_TOKEN, since, until });
    const findings = evaluateD1Usage(usage, { maxRowsReadPerRun: 100_000, maxRowsReadPerDatabase: 1_000_000_000 });
    if (findings.length > 0) await sendWatchAlert(env.ALERT_WEBHOOK, usage, findings);
  },
};
```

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
- **Watch is reactive.** Analytics arrive minutes after the reads, and per-statement figures are Cloudflare's estimates from sampled statements (database totals are the billing dataset). It tells you *what* is reading; the breaker and verified indexes are what act before the invoice. Numbers it shows are labelled as reported by Cloudflare, never as measured locally, and `est_usd` stays parametric.
- **Breaker trips after the read.** See "When it trips" above: set `maxRowsPerQuery` below the cost you are willing to pay once, not the cost you want to prevent.
- Real-binding coverage: `test/miniflare.test.ts` runs the built `dist/breaker.min.js` inside workerd (Miniflare 4) against a real D1 database and a SQLite-backed Durable Object. It is local workerd, not production D1: `rows_read` comes from workerd's local implementation, not Cloudflare's billing pipeline. No npm/JSR release automation yet (see `AGENTS.md`).

## Cloudflare platform facts this relies on

Checked against Cloudflare's docs on 2026-12-18. If Cloudflare changes them, these are the lines to re-check.

| Fact | Effect on rowguard | Source |
|------|-------------------|--------|
| D1 bills rows read: Workers Paid includes 25 billion/month, then $0.001 per million; Free gets 5 million/day | `est_usd` rate; why scans matter | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| Since 2026-09-01, Free-plan D1 queries **fail** after the daily row-read limit until 00:00 UTC | A scan on Free is an outage, not a bill; watch the account before then | [changelog](https://developers.cloudflare.com/changelog/post/2026-09-01-d1-free-tier-limit-enforcement/) |
| DO SQLite rows read/written are billed at the same rates; `cursor.rowsRead` is the billed value | Breaker reads `rowsRead` as you iterate | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [SQL API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) |
| Spending limits (2026-11) exist for Workers and Durable Objects only; not D1. They lag, block the whole product account-wide, and do not guarantee a maximum invoice | rowguard is per-query/per-request and does not replace them; D1 has no Cloudflare cap at all | [spend management](https://developers.cloudflare.com/billing/manage/spend-management/) |
| Budget alerts are processed once a day for the prior day | Watch on an hourly cron reacts sooner | [changelog](https://developers.cloudflare.com/changelog/product/billing/) |
| D1 `meta.rows_read` comes back on `run()`/`all()`/`batch()`; legacy `exec()` returns only `{ count, duration }` | `exec()` is unmeasured; breaker passes it through | [return object](https://developers.cloudflare.com/d1/worker-api/return-object/) |
| D1 limits: 1,000 queries per invocation on Paid (50 Free; a `batch()` counts once), 30 s per query, 50 MB result (from 2026-11-04), 10 GB per database | A huge `SELECT *` can now fail outright; batches are cheap against the query limit | [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| D1 analytics: per-statement data (`d1QueriesAdaptiveGroups`) is estimated from samples; database totals (`d1AnalyticsAdaptiveGroups`) match billing; token needs Account Analytics Read | Watch labels statement figures as Cloudflare estimates | [D1 metrics](https://developers.cloudflare.com/d1/observability/metrics-analytics/) |
| Per-statement insights cap the window at 7 days (31 for databases) | `watch --since` over 7d keeps database totals for the full window and clamps statements to the last 7 days, and says so in the alert | [D1 metrics](https://developers.cloudflare.com/d1/observability/metrics-analytics/) |
| Since 2026-12-15 Workers tracing no longer emits spans (or `rows_read` attributes) for sync DO SQL calls | Use `onTrip` or a custom span to record DO reads | [changelog](https://developers.cloudflare.com/changelog/post/2026-12-15-sync-durable-object-storage-spans/) |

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
