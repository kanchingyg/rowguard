# ETHOS.md — engineering bar for rowguard

Lineage: Augusto’s `wsl-shadow`, `sql-hotroll`, and `flaregate` — sharp, dogfooded tools with honest failure modes, not platform theater.

## Why this exists

Cloudflare bills **D1** and **Durable Objects SQLite** by **rows scanned** (`rows_read` / `rowsRead`). Cloudflare's spending limits (Nov 2026) cover Workers and Durable Objects but **not D1**, and they lag and stop the whole account's product. Reactive GraphQL cron kill-switches (often 5–60 minutes late) fire after the damage. Public shock bills tracked on [Billflare](https://billflare.dev) (as of **2026-12**): **52** documented D1 incidents totaling about **$63.8k**. Indexes and in-request breakers are the controls that act *before* the invoice.

## Core principles

1. **Proof over prose.** Every `CREATE INDEX` suggestion is executed and re-measured on real local rows. Before/after `rows_read` is reported from the live database, not from guessed statistics.
2. **Zero-friction adoption.** One-command demo (`bun run demo`). Dual publish shape (npm + JSR). Bun-first with Node >= 22 compatibility for the breaker and `node:sqlite` path.
3. **Honest failure modes.** If the breaker trips, it says *which* scope (`query` | `request`), the measured rows, and the limit. If USD is shown, it is labeled **parametric** (`est_usd`). The breaker never pretends to be an account-wide budget.
4. **Smallest sharp abstraction (ponytail / YAGNI).** One runtime entry under **2 KB** gzipped with **zero dependencies**. No MCP servers, no agent SDKs, no badge walls.
5. **Dogfood before the tag.** v0.1.0 ships only what is tested here: synthetic but realistic tables, measured SCAN→SEARCH proof, size gate, typecheck, build. Broader dogfooding against local D1 apps is an explicit next pass — not a fake “production ready” claim.
6. **Licensing for real Workers apps.** Package default **MIT**. The runtime breaker (`rowguard/breaker`) is **MIT OR Apache-2.0** so commercial Workers apps can import it without friction.

## Quality bar for changes

- Preserve the measured vs parametric split in APIs, CLI output, and docs.
- Keep the breaker bundle under the hard size budget; fail the build if it regresses.
- Prefer deleting code over adding configuration.
- Cross-platform path and newline hygiene; flaregate infection rules stay accurate when files move.
