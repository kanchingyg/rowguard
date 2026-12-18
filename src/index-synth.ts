/**
 * Candidate covering CREATE INDEX synthesizer + empirical before/after verifier.
 */

import { estUsd } from "./pricing.ts";
import type { SqliteDatabase } from "./sqlite.ts";
import {
  extractCteNames,
  extractOrderByColumnRefs,
  extractTableAliases,
  extractWhereColumnRefs,
  hasLeadingWildcardLike,
  hasOrWhere,
  outerQuerySql,
  quoteIdent,
  unwrapIdent,
  xrayQuery,
  type ColumnRef,
  type XrayResult,
} from "./xray.ts";

export interface IndexCandidate {
  table: string;
  columns: string[];
  sql: string;
  reason: string;
}

export interface VerifyReport {
  before: XrayResult;
  after: XrayResult;
  index: IndexCandidate;
  /** Measured rows_read delta (before - after). Positive means improvement. */
  rows_read_delta: number;
  rows_read_reduction_pct: number;
  /** Parametric only — not measured spend. */
  est_usd_before: number;
  est_usd_after: number;
  verified: boolean;
}

export interface VerifyIndexOptions {
  /** Keep the created index after verification (default: roll back via SAVEPOINT). */
  keepIndex?: boolean;
}

const IDENT_TOKEN =
  String.raw`(?:"(?:[^"]|"")*"|` + "`[^`]*`" + String.raw`|\[[^\]]*\]|\w+)`;

/** Extract primary table; supports optional schema. prefix and quoted names. */
export function extractPrimaryTable(sql: string): string | undefined {
  const cleaned = outerQuerySql(sql);
  const re = new RegExp(
    String.raw`\bFROM\s+(?:(${IDENT_TOKEN})\.)?(${IDENT_TOKEN})`,
    "gi",
  );
  const matches = [...cleaned.matchAll(re)];
  const last = matches[matches.length - 1];
  if (!last?.[2]) return undefined;
  return unwrapIdent(last[2]);
}

function unique(cols: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of cols) {
    const key = c.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/** Short deterministic hash for truncated index names (module-private). */
function shortHash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 6);
}

export function buildIndexName(table: string, columns: string[]): string {
  const base = `idx_${table}_${columns.join("_")}`;
  if (base.length <= 60) return base;
  return `${base.slice(0, 53)}_${shortHash(base)}`;
}

export function assertIndexDdl(sql: string): void {
  const trimmed = sql.trim();
  if (!/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(trimmed)) {
    throw new Error("index candidate must be CREATE [UNIQUE] INDEX …");
  }
  if (trimmed.includes(";")) {
    throw new Error("index candidate must not contain ';' statement separators");
  }
}

/** Real columns on a table via PRAGMA table_info (excludes expression-index phantoms). */
export function tableColumnNames(db: SqliteDatabase, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all();
  return new Set(
    rows
      .map((r) => String(r.name ?? ""))
      .filter(Boolean)
      .map((n) => n.toLowerCase()),
  );
}

function filterExistingColumns(
  db: SqliteDatabase | undefined,
  table: string,
  columns: string[],
): string[] {
  if (!db) return columns;
  const existing = tableColumnNames(db, table);
  return columns.filter((c) => existing.has(c.toLowerCase()));
}

export function synthesizeIndexes(
  sql: string,
  preferredTable?: string,
  db?: SqliteDatabase,
): IndexCandidate[] {
  if (hasLeadingWildcardLike(sql) || hasOrWhere(sql)) {
    return [];
  }

  const table = preferredTable ?? extractPrimaryTable(sql);
  if (!table) return [];

  // Never emit CREATE INDEX on a CTE name (only real tables).
  if (extractCteNames(sql).has(table.toLowerCase())) return [];

  const aliases = extractTableAliases(sql);
  const tableKey = table.toLowerCase();
  const forTable = (ref: ColumnRef): boolean => {
    if (!ref.table) return true;
    const resolved = aliases.get(ref.table.toLowerCase()) ?? ref.table;
    return resolved.toLowerCase() === tableKey;
  };
  // extractWhere/OrderBy already use outerQuerySql (skip CTE bodies).
  const whereRefs = extractWhereColumnRefs(sql).filter(forTable);
  const orderRefs = extractOrderByColumnRefs(sql).filter(forTable);
  const whereCols = unique(whereRefs.map((r) => r.column));
  const orderCols = unique(orderRefs.map((r) => r.column));
  let columns = unique([...whereCols, ...orderCols]);
  columns = filterExistingColumns(db, table, columns);
  if (columns.length === 0) return [];

  const name = buildIndexName(table, columns);
  const colList = columns.map((c) => quoteIdent(c)).join(", ");
  const reasons: string[] = [];
  const keptWhere = whereCols.filter((c) => columns.some((x) => x.toLowerCase() === c.toLowerCase()));
  const keptOrder = orderCols.filter((c) => columns.some((x) => x.toLowerCase() === c.toLowerCase()));
  if (keptWhere.length) reasons.push(`WHERE ${keptWhere.join(", ")}`);
  if (keptOrder.length) reasons.push(`ORDER BY ${keptOrder.join(", ")}`);

  return [
    {
      table,
      columns,
      sql: `CREATE INDEX IF NOT EXISTS ${quoteIdent(name)} ON ${quoteIdent(table)} (${colList})`,
      reason: reasons.join("; "),
    },
  ];
}

export function verifyIndex(
  db: SqliteDatabase,
  sql: string,
  params: unknown[] = [],
  candidate?: IndexCandidate,
  options: VerifyIndexOptions = {},
): VerifyReport {
  const before = xrayQuery(db, sql, params);
  let index =
    candidate ?? synthesizeIndexes(sql, before.scannedTables[0], db)[0];
  if (!index) {
    throw new Error("No index candidate could be synthesized from SQL");
  }
  assertIndexDdl(index.sql);

  const existing = tableColumnNames(db, index.table);
  const missing = index.columns.filter((c) => !existing.has(c.toLowerCase()));
  if (missing.length > 0) {
    if (candidate) {
      throw new Error(
        `index columns not on table ${index.table}: ${missing.join(", ")}`,
      );
    }
    const filtered = filterExistingColumns(db, index.table, index.columns);
    if (filtered.length === 0) {
      throw new Error(
        `index columns not on table ${index.table}: ${missing.join(", ")}`,
      );
    }
    index = synthesizeIndexes(sql, index.table, db)[0]!;
    assertIndexDdl(index.sql);
  }

  db.exec("SAVEPOINT rowguard_verify");
  try {
    db.exec(index.sql);
    const after = xrayQuery(db, sql, params);

    const delta = before.rows_read - after.rows_read;
    const pct = before.rows_read > 0 ? (delta / before.rows_read) * 100 : 0;

    return {
      before,
      after,
      index,
      rows_read_delta: delta,
      rows_read_reduction_pct: pct,
      est_usd_before: estUsd(before.rows_read),
      est_usd_after: estUsd(after.rows_read),
      verified: after.rows_read < before.rows_read && after.scannedTables.length === 0,
    };
  } finally {
    if (!options.keepIndex) {
      try {
        db.exec("ROLLBACK TO rowguard_verify");
      } catch {
        // ignore if savepoint already released
      }
    }
    try {
      db.exec("RELEASE rowguard_verify");
    } catch {
      // ignore
    }
  }
}
