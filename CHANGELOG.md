# Changelog

## Unreleased

### Added
- `rowguard watch`: reads rows read per statement (`d1QueriesAdaptiveGroups`) and per database (`d1AnalyticsAdaptiveGroups`) from Cloudflare's GraphQL Analytics API, applies thresholds (rows per run, read/returned ratio, window totals), prints or posts an alert, exits 2 on findings. Library: `fetchD1Usage`, `evaluateD1Usage`, `sendWatchAlert`.
- `watch --xray-db PATH`: X-rays each flagged statement on a local SQLite copy (placeholders bound to NULL) and proposes an unverified `CREATE INDEX`.
- Breaker: once `maxRowsPerRequest` is spent (throw mode), later queries on that guard are refused before they run.
- `test/miniflare.test.ts`: the built breaker runs in workerd against real D1 and SQLite-backed Durable Object bindings.
- GitHub Actions CI: typecheck, tests, build, `dist/` drift check, Node 22 smoke.

### Fixed
- Batch request-scope trips name the statement that crossed the limit, not the first one.
- `rows_read` is marked as a lower bound when index probes are not fully counted (residual filters, joins, sorted `LIMIT`, `DISTINCT`, aggregates).
- Unknown CLI flags fail instead of being ignored (a mistyped gate flag no longer passes CI).
- `watch` clamps the per-statement window to Cloudflare's 7-day limit and says so; database totals keep the full window.

### Docs
- README: when the breaker trips (after the crossing query is read), and a dated, cited table of the Cloudflare limits rowguard relies on. Corrected the claim about spending limits: since 2026-11 they cover Workers and Durable Objects (including DO SQLite rows), not D1.
- Install from GitHub: the unscoped npm name `rowguard` belongs to an unrelated package.

## 0.1.0

Initial import: X-ray, index synthesizer and verifier, `<2 KB` runtime breaker, CLI `demo` / `xray`, flaregate hook.
