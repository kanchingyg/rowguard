/**
 * Local SQLite query-plan X-ray.
 *
 * Measured rows_read come from real COUNT(*) / result cardinality on the open DB.
 * Never invents sqlite_stat1 stats. est_usd is parametric (see pricing.ts).
 *
 * Caveat: SEARCH steps are measured by result cardinality. With residual WHERE
 * predicates, joins, sorted LIMIT, OFFSET, DISTINCT or aggregates, rows_read is
 * a lower bound.
 */

import { estUsd } from "./pricing.ts";
import type { SqliteDatabase } from "./sqlite.ts";

export type PlanKind = "SCAN" | "SEARCH" | "OTHER";

export interface PlanStep {
  id: number;
  parent: number;
  detail: string;
  kind: PlanKind;
  table?: string;
  index?: string;
  /** Columns the index constrains, from SEARCH … (a=? AND b>?) detail, when present. */
  indexColumns?: string[];
  usesTempBTree: boolean;
}

export interface XrayFinding {
  code:
    | "FULL_SCAN"
    | "UNINDEXED_WHERE"
    | "UNINDEXED_ORDER_BY"
    | "SELECT_STAR_NO_LIMIT"
    | "TEMP_B_TREE"
    | "RESIDUAL_FILTER"
    | "PARTIAL_COUNT"
    | "SKIPPED_RELATION";
  message: string;
  columns?: string[];
}

export interface ColumnRef {
  table?: string;
  column: string;
}

export interface XrayResult {
  sql: string;
  plan: PlanStep[];
  findings: XrayFinding[];
  /** Measured rows examined (real counts on this DB — not sqlite_stat1). */
  rows_read: number;
  /**
   * True when index probes are not fully counted in rows_read: residual WHERE
   * filters, joins, or a result made smaller by a sorted LIMIT, OFFSET,
   * DISTINCT or aggregates.
   */
  rows_read_is_lower_bound: boolean;
  /** Rows returned by executing the query. */
  result_rows: number;
  /** Parametric USD projection from rows_read at D1 paid marginal rate. */
  est_usd: number;
  whereColumns: string[];
  orderByColumns: string[];
  selectStarNoLimit: boolean;
  scannedTables: string[];
  searchedTables: string[];
}

const NON_TABLE_SCAN =
  /^(?:CONSTANT|SUBQUERY|CO-ROUTINE|MATERIALIZE)\b/i;

const SQL_KEYWORDS = new Set([
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "NULL",
  "LIKE",
  "BETWEEN",
  "SELECT",
  "FROM",
  "WHERE",
  "GROUP",
  "ORDER",
  "BY",
  "LIMIT",
  "ASC",
  "DESC",
  "AS",
  "ON",
  "JOIN",
  "LEFT",
  "RIGHT",
  "INNER",
  "OUTER",
  "CROSS",
  "UNION",
  "ALL",
  "DISTINCT",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "WITH",
  "VALUES",
  "EXISTS",
  "TRUE",
  "FALSE",
]);

/**
 * Strip line/block comments and SQL string literals for safer parsing.
 * Only single-quoted `'…'` literals are removed. Double-quoted `"…"`,
 * backticks, and `[…]` are SQLite identifiers and stay intact.
 */
export function stripSqlCommentsAndStrings(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const n = sql[i + 1];
    if (c === "-" && n === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    // SQLite string literal only — identifiers use ", `, or [].
    if (c === "'") {
      out += " ";
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Unwrap `"x"` / `` `x` `` / `[x]` / bare ident; unescape doubled quotes. */
export function unwrapIdent(raw: string): string {
  if (raw.length >= 2) {
    const a = raw[0];
    const b = raw[raw.length - 1];
    if (a === '"' && b === '"') return raw.slice(1, -1).replace(/""/g, '"');
    if (a === "`" && b === "`") return raw.slice(1, -1).replace(/``/g, "`");
    if (a === "[" && b === "]") return raw.slice(1, -1);
  }
  return raw;
}

/** SQLite identifier in SQL text (quoted forms may contain spaces / escaped quotes). */
const IDENT_TOKEN =
  String.raw`(?:"(?:[^"]|"")*"|` + "`[^`]*`" + String.raw`|\[[^\]]*\]|\w+)`;
/** Index / alias token in EXPLAIN QUERY PLAN detail. */
const PLAN_TOKEN =
  String.raw`(?:"(?:[^"]|"")*"|` + "`[^`]*`" + String.raw`|\[[^\]]*\]|\S+)`;

function skipBalancedParens(s: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return s.length;
}

function skipIdentToken(s: string, start: number): number {
  let i = start;
  while (i < s.length && /\s/.test(s[i]!)) i++;
  if (i >= s.length) return i;
  const c = s[i]!;
  if (c === '"') {
    i++;
    while (i < s.length) {
      if (s[i] === '"' && s[i + 1] === '"') {
        i += 2;
        continue;
      }
      if (s[i] === '"') return i + 1;
      i++;
    }
    return s.length;
  }
  if (c === "`") {
    i++;
    while (i < s.length) {
      if (s[i] === "`" && s[i + 1] === "`") {
        i += 2;
        continue;
      }
      if (s[i] === "`") return i + 1;
      i++;
    }
    return s.length;
  }
  if (c === "[") {
    i++;
    while (i < s.length && s[i] !== "]") i++;
    return i < s.length ? i + 1 : s.length;
  }
  while (i < s.length && /[\w$]/.test(s[i]!)) i++;
  return i;
}

/**
 * Walk a leading WITH [RECURSIVE] cte-list. Returns outer-query start index and
 * lowercased CTE names.
 */
function walkWithClause(s: string): { outerStart: number; cteNames: Set<string> } {
  const cteNames = new Set<string>();
  const withHead = s.match(/^WITH\s+(?:RECURSIVE\s+)?/i);
  if (!withHead) return { outerStart: 0, cteNames };
  let i = withHead[0].length;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i]!)) i++;
    const nameStart = i;
    i = skipIdentToken(s, i);
    const raw = s.slice(nameStart, i).trim();
    if (raw) cteNames.add(unwrapIdent(raw).toLowerCase());
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (s[i] === "(") {
      i = skipBalancedParens(s, i);
      while (i < s.length && /\s/.test(s[i]!)) i++;
    }
    if (!/^AS\b/i.test(s.slice(i))) break;
    i += 2;
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (s[i] !== "(") break;
    i = skipBalancedParens(s, i);
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (s[i] === ",") {
      i++;
      continue;
    }
    break;
  }
  return { outerStart: i, cteNames };
}

/**
 * Drop WITH … CTE prefix so WHERE/ORDER BY extractors see the outer query only.
 * Comments/strings should already be stripped (or are stripped here).
 */
export function outerQuerySql(sql: string): string {
  const s = stripSqlCommentsAndStrings(sql).trim();
  const { outerStart } = walkWithClause(s);
  if (outerStart === 0) return s;
  return s.slice(outerStart).trim() || s;
}

/** Lowercased CTE names from a leading WITH [RECURSIVE] prefix. */
export function extractCteNames(sql: string): Set<string> {
  const s = stripSqlCommentsAndStrings(sql).trim();
  return walkWithClause(s).cteNames;
}

/** Blank `"…"`, `` `…` ``, and `[…]` identifiers so keyword scans ignore them. */
function blankQuotedIdents(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === '"') {
      out += " ";
      i++;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === "`") {
      out += " ";
      i++;
      while (i < sql.length) {
        if (sql[i] === "`" && sql[i + 1] === "`") {
          i += 2;
          continue;
        }
        if (sql[i] === "`") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === "[") {
      out += " ";
      i++;
      while (i < sql.length && sql[i] !== "]") i++;
      if (i < sql.length) i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export function assertSelectOnly(sql: string): void {
  const stripped = stripSqlCommentsAndStrings(sql).trim();
  if (!/^(SELECT|WITH|VALUES)\b/i.test(stripped)) {
    throw new Error(
      `rowguard only allows SELECT/WITH/VALUES statements; got: ${stripped.slice(0, 48)}`,
    );
  }
  // Ignore quoted identifiers (e.g. "delete") and allow replace(...) function.
  const forKeywords = blankQuotedIdents(stripped);
  if (
    /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA)\b/i.test(
      forKeywords,
    ) ||
    /\bREPLACE\b(?!\s*\()/i.test(forKeywords)
  ) {
    throw new Error(
      `rowguard rejects mutating SQL (including writable CTEs); got: ${stripped.slice(0, 48)}`,
    );
  }
}

/**
 * Map alias → base table from FROM/JOIN clauses.
 * Subquery aliases map to "" (empty) so callers can skip them.
 */
export function extractTableAliases(sql: string): Map<string, string> {
  const cleaned = outerQuerySql(sql);
  const map = new Map<string, string>();
  // Subquery FROM/JOIN: FROM ( ... ) alias
  const subRe = new RegExp(
    String.raw`\b(?:FROM|JOIN)\s+\([\s\S]*?\)\s*(?:AS\s+)?(${IDENT_TOKEN})`,
    "gi",
  );
  let sm: RegExpExecArray | null;
  while ((sm = subRe.exec(cleaned)) !== null) {
    const alias = unwrapIdent(sm[1] ?? "");
    if (alias && isColumnName(alias)) map.set(alias.toLowerCase(), "");
  }
  // Base relation: FROM [schema.]table [AS] alias? (quoted tables may contain spaces)
  const re = new RegExp(
    String.raw`\b(?:FROM|JOIN)\s+(?:(${IDENT_TOKEN})\.)?(${IDENT_TOKEN})\s*(?:AS\s+)?(${IDENT_TOKEN})?`,
    "gi",
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const table = unwrapIdent(m[2] ?? "");
    const aliasRaw = m[3];
    if (!isColumnName(table)) continue;
    map.set(table.toLowerCase(), table);
    if (aliasRaw) {
      const alias = unwrapIdent(aliasRaw);
      if (
        isColumnName(alias) &&
        alias.toLowerCase() !== table.toLowerCase()
      ) {
        map.set(alias.toLowerCase(), table);
      }
    }
  }
  return map;
}

/**
 * Capture SCAN/SEARCH relation up to ` AS `, ` USING `, or `(` so names with
 * spaces (`my table`) and schema prefixes (`main.orders`) stay intact.
 */
function classifyDetail(detail: string): Pick<
  PlanStep,
  "kind" | "table" | "index" | "indexColumns" | "usesTempBTree"
> {
  const usesTempBTree = /USE TEMP B-TREE/i.test(detail);
  const kindMatch = detail.match(/^(SCAN|SEARCH)\s+/i);
  if (!kindMatch) return { kind: "OTHER", usesTempBTree };

  const kind = kindMatch[1]!.toUpperCase() === "SEARCH" ? "SEARCH" : "SCAN";
  let rest = detail.slice(kindMatch[0].length);
  const term = rest.search(/\s+AS\s+|\s+USING\s+|\(/i);
  const relationRaw = (term < 0 ? rest : rest.slice(0, term)).trim();
  rest = term < 0 ? "" : rest.slice(term);

  if (!relationRaw || NON_TABLE_SCAN.test(relationRaw)) {
    return { kind: "OTHER", usesTempBTree };
  }

  const out: Pick<PlanStep, "kind" | "table" | "index" | "indexColumns" | "usesTempBTree"> = {
    kind,
    usesTempBTree,
  };

  // Prefer AS alias as the plan table label when present (matches prior behavior).
  const asMatch = rest.match(new RegExp(String.raw`^\s+AS\s+(${PLAN_TOKEN})`, "i"));
  if (asMatch?.[1]) {
    out.table = unwrapIdent(asMatch[1]);
    rest = rest.slice(asMatch[0].length);
  } else {
    out.table = unwrapIdent(relationRaw);
  }

  const usingPrefix = rest.match(/^\s+USING\s+(?:COVERING\s+)?INDEX\s+/i);
  if (usingPrefix) {
    rest = rest.slice(usingPrefix[0].length);
    // Index names may contain spaces (`ix st`); capture up to ` (` or EOL.
    const paren = rest.search(/\s*\(/);
    const indexRaw = (paren < 0 ? rest : rest.slice(0, paren)).trim();
    rest = paren < 0 ? "" : rest.slice(paren);
    if (indexRaw) out.index = unwrapIdent(indexRaw);
  }

  const colsMatch = rest.match(/^\s*\(([^)]*)\)/);
  if (colsMatch?.[1] && kind === "SEARCH") {
    const colRe = new RegExp(String.raw`^(${IDENT_TOKEN})\s*[=<>]`, "i");
    out.indexColumns = colsMatch[1]
      .split(/\s+AND\s+/i)
      .map((p) => {
        const cm = p.trim().match(colRe);
        return cm?.[1] ? unwrapIdent(cm[1]) : undefined;
      })
      .filter((c): c is string => Boolean(c));
  }

  return out;
}

export function parseExplainQueryPlan(
  rows: Array<Record<string, unknown>>,
): PlanStep[] {
  return rows.map((row) => {
    const detail = String(row.detail ?? row.Detail ?? "");
    const classified = classifyDetail(detail);
    return {
      id: Number(row.id ?? row.Id ?? 0),
      parent: Number(row.parent ?? row.Parent ?? 0),
      detail,
      ...classified,
    };
  });
}

function isColumnName(col: string): boolean {
  if (!col || /^\d/.test(col)) return false;
  return !SQL_KEYWORDS.has(col.toUpperCase());
}

/** Extract WHERE column refs including optional table/alias qualifier. */
export function extractWhereColumnRefs(sql: string): ColumnRef[] {
  const cleaned = outerQuerySql(sql);
  const where = cleaned.match(
    /\bWHERE\b([\s\S]*?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|$)/i,
  );
  if (!where?.[1]) return [];
  const body = where[1];
  const out: ColumnRef[] = [];
  const seen = new Set<string>();
  const re = new RegExp(
    String.raw`(?:(${IDENT_TOKEN})\.)?(${IDENT_TOKEN})\s*(?:=|!=|<>|IN\s*\(|IS\s+NULL|IS\s+NOT\s+NULL|LIKE|BETWEEN|<|>|<=|>=)`,
    "gi",
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const table = m[1] ? unwrapIdent(m[1]) : undefined;
    const column = unwrapIdent(m[2] ?? "");
    if (!column || !isColumnName(column)) continue;
    const key = `${(table ?? "").toLowerCase()}.${column.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ref: ColumnRef = { column };
    if (table && isColumnName(table)) ref.table = table;
    out.push(ref);
  }
  return out;
}

/** Extract simple equality / IN / BETWEEN column refs from WHERE (best-effort). */
export function extractWhereColumns(sql: string): string[] {
  return [...new Set(extractWhereColumnRefs(sql).map((r) => r.column))];
}

/** Extract ORDER BY column refs including optional table/alias qualifier. */
export function extractOrderByColumnRefs(sql: string): ColumnRef[] {
  const cleaned = outerQuerySql(sql);
  const order = cleaned.match(/\bORDER\s+BY\b([\s\S]*?)(?:\bLIMIT\b|$)/i);
  if (!order?.[1]) return [];
  const out: ColumnRef[] = [];
  const seen = new Set<string>();
  const partRe = new RegExp(String.raw`^(?:(${IDENT_TOKEN})\.)?(${IDENT_TOKEN})`);
  for (const part of order[1].split(",")) {
    const m = part.trim().match(partRe);
    const table = m?.[1] ? unwrapIdent(m[1]) : undefined;
    const column = m?.[2] ? unwrapIdent(m[2]) : undefined;
    if (!column || !isColumnName(column)) continue;
    const key = `${(table ?? "").toLowerCase()}.${column.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ref: ColumnRef = { column };
    if (table && isColumnName(table)) ref.table = table;
    out.push(ref);
  }
  return out;
}

export function extractOrderByColumns(sql: string): string[] {
  return [...new Set(extractOrderByColumnRefs(sql).map((r) => r.column))];
}

/** True when WHERE contains a leading-wildcard LIKE '%…' (B-tree index useless). */
export function hasLeadingWildcardLike(sql: string): boolean {
  // Single-quoted literals only — `"…"` is an identifier in SQLite.
  return /\bLIKE\s+'%/i.test(sql);
}

/** Detect multi-branch OR in WHERE (best-effort; skips synthesizing OR indexes). */
export function hasOrWhere(sql: string): boolean {
  const cleaned = outerQuerySql(sql);
  const where = cleaned.match(
    /\bWHERE\b([\s\S]*?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|$)/i,
  );
  if (!where?.[1]) return false;
  return /\bOR\b/i.test(where[1]);
}

/**
 * True when the outer query can return fewer rows than its index probes read.
 * A plain LIMIT stops early, so it only counts when a sort reads everything first.
 */
export function collapsesRows(sql: string, sorts = false): boolean {
  const s = blankQuotedIdents(outerQuerySql(sql));
  return (
    (sorts && /\bLIMIT\b/i.test(s)) ||
    /\bLIMIT\s+[^,]+,/i.test(s) ||
    /\b(?:OFFSET|DISTINCT|GROUP\s+BY|HAVING|INTERSECT|EXCEPT|UNION)\b/i.test(s) ||
    /\b(?:COUNT|SUM|TOTAL|AVG|MIN|MAX|GROUP_CONCAT|STRING_AGG|JSON_GROUP_ARRAY|JSON_GROUP_OBJECT)\s*\(/i.test(s)
  );
}

export function hasSelectStarNoLimit(sql: string): boolean {
  const normalized = outerQuerySql(sql).replace(/\s+/g, " ").trim();
  if (
    !/\bSELECT\s+(?:(?:\w+|"(?:[^"]|"")*"|`[^`]+`|\[[^\]]+\])\.)?\*/i.test(
      normalized,
    )
  ) {
    return false;
  }
  return !/\bLIMIT\b/i.test(normalized);
}

/** Quote a SQL identifier (exported for index-synth). */
export function quoteIdent(id: string): string {
  return `"${id.replace(/"/g, '""')}"`;
}

function isRealTableName(table: string): boolean {
  return Boolean(table) && !NON_TABLE_SCAN.test(table);
}

function relationExists(db: SqliteDatabase, name: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS o FROM sqlite_master WHERE type IN ('table','view') AND name = ?
       UNION ALL
       SELECT 1 AS o FROM sqlite_temp_master WHERE type IN ('table','view') AND name = ?
       LIMIT 1`,
    )
    .get(name, name);
  return Boolean(row);
}

/**
 * Resolve `main.table` / `temp.table` → bare `table` when needed.
 * Never strip attached-DB schemas (e.g. `aux.orders`) — that would miscount
 * another database's table; those become SKIPPED_RELATION instead.
 */
export function resolveSchemaTable(
  db: SqliteDatabase,
  name: string,
): { table?: string; skipped?: string } {
  if (relationExists(db, name)) return { table: name };
  const dot = name.indexOf(".");
  if (dot > 0) {
    const schema = name.slice(0, dot);
    const bare = name.slice(dot + 1);
    if (
      bare &&
      /^(main|temp)$/i.test(schema) &&
      relationExists(db, bare)
    ) {
      return { table: bare };
    }
  }
  return { skipped: `no such table/view '${name}'` };
}

function resolveRelation(
  name: string,
  aliases: Map<string, string>,
): { table?: string; skipReason?: string } {
  const key = name.toLowerCase();
  if (aliases.has(key)) {
    const base = aliases.get(key)!;
    if (base === "") return { skipReason: `subquery/virtual alias '${name}'` };
    return { table: base };
  }
  if (!isRealTableName(name)) return { skipReason: `non-table relation '${name}'` };
  return { table: name };
}

function measuredTableCount(
  db: SqliteDatabase,
  table: string,
): { count: number; table?: string; skipped?: string } {
  const resolved = resolveSchemaTable(db, table);
  if (resolved.skipped || !resolved.table) {
    return { count: 0, skipped: resolved.skipped ?? `no such table/view '${table}'` };
  }
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(resolved.table)}`)
    .get();
  return { count: Number(row?.c ?? 0), table: resolved.table };
}

/**
 * Measure rows examined for this plan on the live DB.
 * SCAN tables → COUNT(*) of that table (alias-resolved). SEARCH-only → result row count.
 */
export function measureRowsRead(
  db: SqliteDatabase,
  plan: PlanStep[],
  resultRows: number,
  aliases: Map<string, string> = new Map(),
): {
  rows_read: number;
  scannedTables: string[];
  searchedTables: string[];
  skipped: string[];
} {
  const scanned = new Set<string>();
  const searched = new Set<string>();
  const skipped: string[] = [];

  for (const step of plan) {
    if (!step.table) continue;
    const resolved = resolveRelation(step.table, aliases);
    if (resolved.skipReason) {
      skipped.push(resolved.skipReason);
      continue;
    }
    const table = resolved.table!;
    if (step.kind === "SCAN") scanned.add(table);
    if (step.kind === "SEARCH") searched.add(table);
  }

  if (scanned.size > 0) {
    let total = 0;
    const physical = new Set<string>();
    for (const table of scanned) {
      const m = measuredTableCount(db, table);
      if (m.skipped || !m.table) {
        skipped.push(m.skipped ?? `no such table/view '${table}'`);
        continue;
      }
      physical.add(m.table);
      total += m.count;
    }
    return {
      rows_read: total,
      scannedTables: [...physical],
      searchedTables: [...searched],
      skipped,
    };
  }

  // Resolve schema prefixes on SEARCH-only plans too.
  const physicalSearch = new Set<string>();
  for (const table of searched) {
    const m = resolveSchemaTable(db, table);
    if (m.skipped || !m.table) {
      skipped.push(m.skipped ?? `no such table/view '${table}'`);
      continue;
    }
    physicalSearch.add(m.table);
  }

  return {
    rows_read: resultRows,
    scannedTables: [],
    searchedTables: [...physicalSearch],
    skipped,
  };
}

/** The column that aliases rowid, if the table declares one. */
function integerPrimaryKey(db: SqliteDatabase, table: string): string | undefined {
  const keys = db
    .prepare(`PRAGMA table_info(${quoteIdent(table)})`)
    .all()
    .filter((c) => Number(c.pk) > 0);
  const only = keys.length === 1 ? keys[0] : undefined;
  return only && /^integer$/i.test(String(only.type)) ? String(only.name) : undefined;
}

export function xrayQuery(
  db: SqliteDatabase,
  sql: string,
  params: unknown[] = [],
): XrayResult {
  assertSelectOnly(sql);
  const aliases = extractTableAliases(sql);
  const planRows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  const plan = parseExplainQueryPlan(planRows);
  const resultRows = db.prepare(sql).all(...params);
  const measured = measureRowsRead(db, plan, resultRows.length, aliases);
  const whereColumns = extractWhereColumns(sql);
  const orderByColumns = extractOrderByColumns(sql);
  const selectStarNoLimit = hasSelectStarNoLimit(sql);

  const findings: XrayFinding[] = [];
  for (const msg of measured.skipped) {
    findings.push({ code: "SKIPPED_RELATION", message: msg });
  }
  if (measured.scannedTables.length > 0) {
    findings.push({
      code: "FULL_SCAN",
      message: `Full table SCAN on ${measured.scannedTables.join(", ")} (measured rows_read=${measured.rows_read})`,
    });
  }
  if (measured.scannedTables.length > 0 && whereColumns.length > 0) {
    findings.push({
      code: "UNINDEXED_WHERE",
      message: `WHERE columns may be unindexed: ${whereColumns.join(", ")}`,
      columns: whereColumns,
    });
  }

  const indexCols = new Set<string>();
  for (const step of plan) {
    if (step.kind === "SEARCH" && step.indexColumns) {
      for (const c of step.indexColumns) {
        indexCols.add(c.toLowerCase());
        // "INTEGER PRIMARY KEY (rowid=?)" is the declared key column.
        if (c.toLowerCase() === "rowid") {
          for (const table of measured.searchedTables) {
            const key = integerPrimaryKey(db, table);
            if (key) indexCols.add(key.toLowerCase());
          }
        }
      }
    }
  }
  const residual = whereColumns.filter((c) => !indexCols.has(c.toLowerCase()));
  const residualFilter =
    measured.scannedTables.length === 0 &&
    measured.searchedTables.length > 0 &&
    indexCols.size > 0 &&
    residual.length > 0;
  if (residualFilter) {
    findings.push({
      code: "RESIDUAL_FILTER",
      message: `SEARCH uses index but residual unindexed WHERE filters remain: ${residual.join(", ")} — rows_read is a lower bound`,
      columns: residual,
    });
  }

  const searches = plan.filter((p) => p.kind === "SEARCH").length;
  const partialCount =
    searches > 0 &&
    (searches > 1 || measured.scannedTables.length > 0 || collapsesRows(sql, plan.some((p) => p.usesTempBTree)));
  if (partialCount) {
    findings.push({
      code: "PARTIAL_COUNT",
      message:
        "Index probes read more rows than this count shows (join, sorted LIMIT, OFFSET, DISTINCT or aggregate) — rows_read is a lower bound",
    });
  }

  const hasTempOrder = plan.some((p) => p.usesTempBTree);
  if (hasTempOrder) {
    findings.push({
      code: "TEMP_B_TREE",
      message: "Plan uses TEMP B-TREE (often unindexed ORDER BY)",
      columns: orderByColumns,
    });
  }
  if (orderByColumns.length > 0 && (measured.scannedTables.length > 0 || hasTempOrder)) {
    findings.push({
      code: "UNINDEXED_ORDER_BY",
      message: `ORDER BY columns may be unindexed: ${orderByColumns.join(", ")}`,
      columns: orderByColumns,
    });
  }
  if (selectStarNoLimit) {
    findings.push({
      code: "SELECT_STAR_NO_LIMIT",
      message: "SELECT * without LIMIT — unbounded result payload risk",
    });
  }

  return {
    sql,
    plan,
    findings,
    rows_read: measured.rows_read,
    rows_read_is_lower_bound: residualFilter || partialCount,
    result_rows: resultRows.length,
    est_usd: estUsd(measured.rows_read),
    whereColumns,
    orderByColumns,
    selectStarNoLimit,
    scannedTables: measured.scannedTables,
    searchedTables: measured.searchedTables,
  };
}
