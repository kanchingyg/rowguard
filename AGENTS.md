# AGENTS.md — working manual for coding agents

This repo is built so **Claude Code**, **Cursor / Grok Build**, and **Codex** can edit it side by side. Read this before changing code.

## Layout and ownership

```
src/breaker.ts          Runtime circuit breaker (rowguard/breaker). Zero deps. Size-critical.
src/xray.ts             EXPLAIN QUERY PLAN parser + measured rows_read X-ray.
src/index-synth.ts      CREATE INDEX candidate synth + empirical before/after verifier.
src/pricing.ts          Parametric est_usd only (D1 paid marginal rate). Never “measured spend”.
src/sqlite.ts           bun:sqlite / node:sqlite adapter for local X-ray + CLI.
src/watch.ts            D1 GraphQL analytics fetch + thresholds + webhook alert. fetch only; also built as `rowguard/watch` (Workers-safe).
src/watch-xray.ts       X-ray flagged watch statements on a local copy (NULL params, LIMIT/OFFSET -1) + candidate index.
src/cli.ts              CLI entry: `rowguard demo`, `rowguard xray`, `rowguard watch`.
src/flaregate-hook.ts   Plugin hook for flaregate infected-file test gate.
src/index.ts            Library barrel (re-exports). Not the tiny breaker entry.
scripts/build.ts        Emits dist/, minifies breaker, enforces <2 KB gzip budget.
test/                   Unit + integration tests (bun:test).
dist/                   Precompiled publish artifacts (committed after build for JSR/npm readiness).
```

**Module boundaries**

| Area | Owns | Must not |
|------|------|----------|
| `breaker` | D1 + DO SQLite wrappers, trip errors, request counters | Import Node/Bun APIs, SQLite, CLI, pricing, xray |
| `xray` / `index-synth` | Local plan analysis + verified indexes | Fake Cloudflare account caps; invent `sqlite_stat1` |
| `watch` | Cloudflare-reported D1 row counts, thresholds, alerts | Import Node/Bun APIs (runs in Workers); call its numbers measured or billed |
| `cli` | UX + demo seed | Change breaker size budget |
| `flaregate-hook` | Infected-file mapping + test commands | Spawn MCP / agent wrappers |

## Commands

Primary runtime: **Bun**. Node **>= 22** is the compatibility target for the breaker and `node:sqlite` path.

```bash
bun install
bun run test          # full unit + integration suite
bun run typecheck     # tsc --noEmit
bun run build         # dist/ + breaker gzip < 2 KB check
bun run demo          # reproducible demo (default 100k rows)
bun run src/cli.ts demo --rows 1000000   # 1M-row demo

# Node >=22 compatibility smoke (breaker bundle; run after build)
bun run test:node     # or: npm run test:node
npm test              # maps to `bun test` — requires bun on PATH for the full suite
node --check dist/breaker.min.js
```

## Hard invariants

1. **`<2 KB` minified+gzipped** zero-dependency budget for `rowguard/breaker` (`src/breaker.ts` → `dist/breaker.min.js`). Enforced in `scripts/build.ts` and `test/breaker-size.test.ts`. Do not add imports, polyfills, or Workers type packages to the breaker entry.
2. **Measured `rows_read` ≠ parametric `est_usd`.** X-ray measures live `COUNT(*)` for `SCAN` plans (and result cardinality for index `SEARCH`). Never invent or trust `sqlite_stat1` on tiny test DBs. Label USD as `est_usd` / parametric only (`$0.001` per 1M rows read, Workers Paid marginal rate).
3. **Honest scope.** The runtime breaker is **per-query / per-request / per-isolate**. It is **not** a global Cloudflare account spend cap. Cloudflare spending limits cover Workers and Durable Objects (incl. DO SQLite rows), not D1, and lag. Keep README's "Cloudflare platform facts" table cited and dated when you touch these claims.
4. **No bloat.** Zero MCP servers, zero AI-agent wrapper packages, zero marketing badges in README.
5. **Portable.** Intel macOS, Linux, Windows/WSL (LF via `.gitattributes`), Android Termux. Keep scripts CRLF-safe; no Bash-only one-liners in published bin without a Node/Bun shebang path.
6. **flaregate hook.** Changes that affect tests must keep `src/flaregate-hook.ts` accurate (`infectedFiles` + `testCommands`).

## Built now (v0.1.0) vs deferred

**Shipped**

- `rowguard/breaker` — D1 `prepare`/`bind`/`all`/`first`/`run`/`raw`/`batch` + DO `SqlStorage.exec` cursor wrap; `maxRowsPerQuery` / `maxRowsPerRequest`; `mode: throw|warn`; `onTrip`; `RowGuardTripError`.
- Local X-ray + index synthesizer + empirical verifier.
- CLI `demo` / `xray` / `watch`.
- `watch --xray-db`: flagged statements X-rayed on a local copy with a candidate index (unverified; params unknown).
- `watch`: D1 GraphQL analytics (`d1QueriesAdaptiveGroups`, `d1AnalyticsAdaptiveGroups`) → thresholds → text / JSON / webhook, exit 2 on findings.
- Tests, typecheck, build, size gate. `test/miniflare.test.ts` runs the built breaker in workerd against real D1 and DO SQLite bindings (Miniflare 4 dev dependency; the breaker itself stays zero-dependency).
- Docs: `AGENTS.md`, `ETHOS.md`, `README.md`.
- Dual license note for breaker (MIT OR Apache-2.0); package default MIT.
- `package.json` dual exports + `jsr.json` ready for publish (artifacts in `dist/`).

**Intentionally deferred (next agent pass)**

- Dogfood fixtures captured from local D1 apps (real schemas, not only synthetic `orders`).
- npm + JSR release workflow (tags, provenance, changelog automation). The unscoped npm name `rowguard` is taken by an unrelated package (supabase-community RLS DSL), so the npm release needs a scoped name; JSR already uses `@augusto/rowguard`.

## Collaboration notes

- Prefer the smallest correct diff (ponytail / YAGNI).
- Exhaustive `switch` on unions with `never` in `default`.
- Imports at top of file only.
- Do not publish this package as a web app.
- The breaker trips after a query's rows are read; in throw mode a spent request budget refuses later queries before they run (`gate()` in `breaker.ts`). Keep both behaviours tested.
- Work on `main` unless a human asks for a branch/PR.
