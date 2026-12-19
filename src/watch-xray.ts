/**
 * Close the loop from a `watch` alert to a fix: X-ray each flagged statement
 * against a local copy of the database and propose an index.
 *
 * Cloudflare does not capture bound parameters, so placeholders are bound to
 * NULL. The plan (SCAN vs SEARCH) is real for that SQL on that schema;
 * `rows_read` is measured on the local copy, not the production database, and
 * the index is a candidate: verify it with `rowguard xray` and real values.
 */

import { synthesizeIndexes, type IndexCandidate } from "./index-synth.ts";
import type { SqliteDatabase } from "./sqlite.ts";
import type { WatchFinding } from "./watch.ts";
import { assertSelectOnly, stripSqlCommentsAndStrings, xrayQuery, type XrayResult } from "./xray.ts";

export interface WatchXray {
  query: string;
  xray?: XrayResult;
  /** First synthesized candidate, unverified. */
  index?: IndexCandidate;
  /** Why this statement was not X-rayed (not a SELECT, missing table, …). */
  skipped?: string;
}

/** Parameters a statement expects: bare `?` count, or the highest `?N`. */
export function placeholderCount(sql: string): number {
  const stripped = stripSqlCommentsAndStrings(sql);
  let bare = 0;
  let numbered = 0;
  for (const m of stripped.matchAll(/\?(\d+)?/g)) {
    if (m[1] === undefined) bare += 1;
    else numbered = Math.max(numbered, Number(m[1]));
  }
  return Math.max(bare, numbered);
}

/**
 * Bindings for `sql`: NULL, except LIMIT/OFFSET placeholders, which SQLite
 * rejects as NULL ("datatype mismatch"). LIMIT -1 is unbounded; a negative
 * OFFSET counts as 0.
 */
export function watchParams(sql: string): (number | null)[] {
  const stripped = stripSqlCommentsAndStrings(sql);
  const params = new Array<number | null>(placeholderCount(sql)).fill(null);
  let bare = 0;
  for (const m of stripped.matchAll(/\?(\d+)?/g)) {
    const i = m[1] === undefined ? bare++ : Number(m[1]) - 1;
    const before = stripped.slice(0, m.index);
    if (/\b(?:LIMIT|OFFSET)\s*$/i.test(before) || /\bLIMIT\s+[^,]+,\s*$/i.test(before)) params[i] = -1;
  }
  return params;
}

/** X-ray the distinct statements behind `findings`, in finding order. */
export function xrayWatchFindings(db: SqliteDatabase, findings: readonly WatchFinding[]): WatchXray[] {
  const seen = new Set<string>();
  const out: WatchXray[] = [];
  for (const f of findings) {
    if (f.query === undefined || seen.has(f.query)) continue;
    seen.add(f.query);
    try {
      assertSelectOnly(f.query);
      const xray = xrayQuery(db, f.query, watchParams(f.query));
      const index = synthesizeIndexes(f.query, undefined, db)[0];
      out.push(index ? { query: f.query, xray, index } : { query: f.query, xray });
    } catch (err) {
      out.push({ query: f.query, skipped: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

export function formatWatchXray(items: readonly WatchXray[]): string {
  if (items.length === 0) return "";
  const lines = ["", "xray on the local copy (placeholders bound to NULL, LIMIT/OFFSET to -1; rows_read is this copy's, not production's):"];
  for (const item of items) {
    lines.push(`- ${item.query.replace(/\s+/g, " ").trim().slice(0, 120)}`);
    if (item.skipped) {
      lines.push(`    skipped: ${item.skipped}`);
      continue;
    }
    for (const step of item.xray?.plan ?? []) lines.push(`    plan: ${step.detail}`);
    lines.push(`    measured rows_read (local): ${item.xray?.rows_read ?? 0}`);
    if (item.index) {
      lines.push(`    candidate (unverified): ${item.index.sql}`);
      lines.push("    check: verifyIndex() on the copy with real params, or create it and re-run rowguard xray --param …");
    }
  }
  return lines.join("\n");
}
