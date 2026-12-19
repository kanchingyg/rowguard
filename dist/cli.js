#!/usr/bin/env node
// @bun

// src/cli.ts
import { existsSync } from "fs";

// src/pricing.ts
var USD_PER_MILLION_ROWS_READ = 0.001;
var WORKERS_PAID_INCLUDED_ROWS_READ_PER_MONTH = 25000000000;
function finiteOrThrow(n, label) {
  if (!Number.isFinite(n)) {
    throw new Error(`${label} must be a finite number`);
  }
  return n;
}
function estUsd(rowsRead, options = {}) {
  const rows = Math.max(0, finiteOrThrow(rowsRead, "rowsRead"));
  let billable = rows;
  if (options.beyondIncluded) {
    const included = finiteOrThrow(options.includedRows ?? WORKERS_PAID_INCLUDED_ROWS_READ_PER_MONTH, "includedRows");
    billable = Math.max(0, rows - included);
  }
  return billable / 1e6 * USD_PER_MILLION_ROWS_READ;
}
function projectRowsAtScale(rowsPerQuery, queries) {
  return Math.max(0, finiteOrThrow(rowsPerQuery, "rowsPerQuery")) * Math.max(0, finiteOrThrow(queries, "queries"));
}

// src/xray.ts
var NON_TABLE_SCAN = /^(?:CONSTANT|SUBQUERY|CO-ROUTINE|MATERIALIZE)\b/i;
var SQL_KEYWORDS = new Set([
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
  "FALSE"
]);
function stripSqlCommentsAndStrings(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const n = sql[i + 1];
    if (c === "-" && n === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== `
`)
        i++;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/"))
        i++;
      i += 2;
      continue;
    }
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
function unwrapIdent(raw) {
  if (raw.length >= 2) {
    const a = raw[0];
    const b = raw[raw.length - 1];
    if (a === '"' && b === '"')
      return raw.slice(1, -1).replace(/""/g, '"');
    if (a === "`" && b === "`")
      return raw.slice(1, -1).replace(/``/g, "`");
    if (a === "[" && b === "]")
      return raw.slice(1, -1);
  }
  return raw;
}
var IDENT_TOKEN = String.raw`(?:"(?:[^"]|"")*"|` + "`[^`]*`" + String.raw`|\[[^\]]*\]|\w+)`;
var PLAN_TOKEN = String.raw`(?:"(?:[^"]|"")*"|` + "`[^`]*`" + String.raw`|\[[^\]]*\]|\S+)`;
function skipBalancedParens(s, openIdx) {
  let depth = 0;
  for (let i = openIdx;i < s.length; i++) {
    const ch = s[i];
    if (ch === "(")
      depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0)
        return i + 1;
    }
  }
  return s.length;
}
function skipIdentToken(s, start) {
  let i = start;
  while (i < s.length && /\s/.test(s[i]))
    i++;
  if (i >= s.length)
    return i;
  const c = s[i];
  if (c === '"') {
    i++;
    while (i < s.length) {
      if (s[i] === '"' && s[i + 1] === '"') {
        i += 2;
        continue;
      }
      if (s[i] === '"')
        return i + 1;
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
      if (s[i] === "`")
        return i + 1;
      i++;
    }
    return s.length;
  }
  if (c === "[") {
    i++;
    while (i < s.length && s[i] !== "]")
      i++;
    return i < s.length ? i + 1 : s.length;
  }
  while (i < s.length && /[\w$]/.test(s[i]))
    i++;
  return i;
}
function walkWithClause(s) {
  const cteNames = new Set;
  const withHead = s.match(/^WITH\s+(?:RECURSIVE\s+)?/i);
  if (!withHead)
    return { outerStart: 0, cteNames };
  let i = withHead[0].length;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i]))
      i++;
    const nameStart = i;
    i = skipIdentToken(s, i);
    const raw = s.slice(nameStart, i).trim();
    if (raw)
      cteNames.add(unwrapIdent(raw).toLowerCase());
    while (i < s.length && /\s/.test(s[i]))
      i++;
    if (s[i] === "(") {
      i = skipBalancedParens(s, i);
      while (i < s.length && /\s/.test(s[i]))
        i++;
    }
    if (!/^AS\b/i.test(s.slice(i)))
      break;
    i += 2;
    while (i < s.length && /\s/.test(s[i]))
      i++;
    if (s[i] !== "(")
      break;
    i = skipBalancedParens(s, i);
    while (i < s.length && /\s/.test(s[i]))
      i++;
    if (s[i] === ",") {
      i++;
      continue;
    }
    break;
  }
  return { outerStart: i, cteNames };
}
function outerQuerySql(sql) {
  const s = stripSqlCommentsAndStrings(sql).trim();
  const { outerStart } = walkWithClause(s);
  if (outerStart === 0)
    return s;
  return s.slice(outerStart).trim() || s;
}
function extractCteNames(sql) {
  const s = stripSqlCommentsAndStrings(sql).trim();
  return walkWithClause(s).cteNames;
}
function blankQuotedIdents(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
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
      while (i < sql.length && sql[i] !== "]")
        i++;
      if (i < sql.length)
        i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
function assertSelectOnly(sql) {
  const stripped = stripSqlCommentsAndStrings(sql).trim();
  if (!/^(SELECT|WITH|VALUES)\b/i.test(stripped)) {
    throw new Error(`rowguard only allows SELECT/WITH/VALUES statements; got: ${stripped.slice(0, 48)}`);
  }
  const forKeywords = blankQuotedIdents(stripped);
  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA)\b/i.test(forKeywords) || /\bREPLACE\b(?!\s*\()/i.test(forKeywords)) {
    throw new Error(`rowguard rejects mutating SQL (including writable CTEs); got: ${stripped.slice(0, 48)}`);
  }
}
function extractTableAliases(sql) {
  const cleaned = outerQuerySql(sql);
  const map = new Map;
  const subRe = new RegExp(String.raw`\b(?:FROM|JOIN)\s+\([\s\S]*?\)\s*(?:AS\s+)?(${IDENT_TOKEN})`, "gi");
  let sm;
  while ((sm = subRe.exec(cleaned)) !== null) {
    const alias = unwrapIdent(sm[1] ?? "");
    if (alias && isColumnName(alias))
      map.set(alias.toLowerCase(), "");
  }
  const re = new RegExp(String.raw`\b(?:FROM|JOIN)\s+(?:(${IDENT_TOKEN})\.)?(${IDENT_TOKEN})\s*(?:AS\s+)?(${IDENT_TOKEN})?`, "gi");
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    const table = unwrapIdent(m[2] ?? "");
    const aliasRaw = m[3];
    if (!isColumnName(table))
      continue;
    map.set(table.toLowerCase(), table);
    if (aliasRaw) {
      const alias = unwrapIdent(aliasRaw);
      if (isColumnName(alias) && alias.toLowerCase() !== table.toLowerCase()) {
        map.set(alias.toLowerCase(), table);
      }
    }
  }
  return map;
}
function classifyDetail(detail) {
  const usesTempBTree = /USE TEMP B-TREE/i.test(detail);
  const kindMatch = detail.match(/^(SCAN|SEARCH)\s+/i);
  if (!kindMatch)
    return { kind: "OTHER", usesTempBTree };
  const kind = kindMatch[1].toUpperCase() === "SEARCH" ? "SEARCH" : "SCAN";
  let rest = detail.slice(kindMatch[0].length);
  const term = rest.search(/\s+AS\s+|\s+USING\s+|\(/i);
  const relationRaw = (term < 0 ? rest : rest.slice(0, term)).trim();
  rest = term < 0 ? "" : rest.slice(term);
  if (!relationRaw || NON_TABLE_SCAN.test(relationRaw)) {
    return { kind: "OTHER", usesTempBTree };
  }
  const out = {
    kind,
    usesTempBTree
  };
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
    const paren = rest.search(/\s*\(/);
    const indexRaw = (paren < 0 ? rest : rest.slice(0, paren)).trim();
    rest = paren < 0 ? "" : rest.slice(paren);
    if (indexRaw)
      out.index = unwrapIdent(indexRaw);
  }
  const colsMatch = rest.match(/^\s*\(([^)]*)\)/);
  if (colsMatch?.[1] && kind === "SEARCH") {
    const colRe = new RegExp(String.raw`^(${IDENT_TOKEN})\s*[=<>]`, "i");
    out.indexColumns = colsMatch[1].split(/\s+AND\s+/i).map((p) => {
      const cm = p.trim().match(colRe);
      return cm?.[1] ? unwrapIdent(cm[1]) : undefined;
    }).filter((c) => Boolean(c));
  }
  return out;
}
function parseExplainQueryPlan(rows) {
  return rows.map((row) => {
    const detail = String(row.detail ?? row.Detail ?? "");
    const classified = classifyDetail(detail);
    return {
      id: Number(row.id ?? row.Id ?? 0),
      parent: Number(row.parent ?? row.Parent ?? 0),
      detail,
      ...classified
    };
  });
}
function isColumnName(col) {
  if (!col || /^\d/.test(col))
    return false;
  return !SQL_KEYWORDS.has(col.toUpperCase());
}
function extractWhereColumnRefs(sql) {
  const cleaned = outerQuerySql(sql);
  const where = cleaned.match(/\bWHERE\b([\s\S]*?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|$)/i);
  if (!where?.[1])
    return [];
  const body = where[1];
  const out = [];
  const seen = new Set;
  const re = new RegExp(String.raw`(?:(${IDENT_TOKEN})\.)?(${IDENT_TOKEN})\s*(?:=|!=|<>|IN\s*\(|IS\s+NULL|IS\s+NOT\s+NULL|LIKE|BETWEEN|<|>|<=|>=)`, "gi");
  let m;
  while ((m = re.exec(body)) !== null) {
    const table = m[1] ? unwrapIdent(m[1]) : undefined;
    const column = unwrapIdent(m[2] ?? "");
    if (!column || !isColumnName(column))
      continue;
    const key = `${(table ?? "").toLowerCase()}.${column.toLowerCase()}`;
    if (seen.has(key))
      continue;
    seen.add(key);
    const ref = { column };
    if (table && isColumnName(table))
      ref.table = table;
    out.push(ref);
  }
  return out;
}
function extractWhereColumns(sql) {
  return [...new Set(extractWhereColumnRefs(sql).map((r) => r.column))];
}
function extractOrderByColumnRefs(sql) {
  const cleaned = outerQuerySql(sql);
  const order = cleaned.match(/\bORDER\s+BY\b([\s\S]*?)(?:\bLIMIT\b|$)/i);
  if (!order?.[1])
    return [];
  const out = [];
  const seen = new Set;
  const partRe = new RegExp(String.raw`^(?:(${IDENT_TOKEN})\.)?(${IDENT_TOKEN})`);
  for (const part of order[1].split(",")) {
    const m = part.trim().match(partRe);
    const table = m?.[1] ? unwrapIdent(m[1]) : undefined;
    const column = m?.[2] ? unwrapIdent(m[2]) : undefined;
    if (!column || !isColumnName(column))
      continue;
    const key = `${(table ?? "").toLowerCase()}.${column.toLowerCase()}`;
    if (seen.has(key))
      continue;
    seen.add(key);
    const ref = { column };
    if (table && isColumnName(table))
      ref.table = table;
    out.push(ref);
  }
  return out;
}
function extractOrderByColumns(sql) {
  return [...new Set(extractOrderByColumnRefs(sql).map((r) => r.column))];
}
function hasLeadingWildcardLike(sql) {
  return /\bLIKE\s+'%/i.test(sql);
}
function hasOrWhere(sql) {
  const cleaned = outerQuerySql(sql);
  const where = cleaned.match(/\bWHERE\b([\s\S]*?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|$)/i);
  if (!where?.[1])
    return false;
  return /\bOR\b/i.test(where[1]);
}
function collapsesRows(sql, sorts = false) {
  const s = blankQuotedIdents(outerQuerySql(sql));
  return sorts && /\bLIMIT\b/i.test(s) || /\bLIMIT\s+[^,]+,/i.test(s) || /\b(?:OFFSET|DISTINCT|GROUP\s+BY|HAVING|INTERSECT|EXCEPT|UNION)\b/i.test(s) || /\b(?:COUNT|SUM|TOTAL|AVG|MIN|MAX|GROUP_CONCAT|STRING_AGG|JSON_GROUP_ARRAY|JSON_GROUP_OBJECT)\s*\(/i.test(s);
}
function hasSelectStarNoLimit(sql) {
  const normalized = outerQuerySql(sql).replace(/\s+/g, " ").trim();
  if (!/\bSELECT\s+(?:(?:\w+|"(?:[^"]|"")*"|`[^`]+`|\[[^\]]+\])\.)?\*/i.test(normalized)) {
    return false;
  }
  return !/\bLIMIT\b/i.test(normalized);
}
function quoteIdent(id) {
  return `"${id.replace(/"/g, '""')}"`;
}
function isRealTableName(table) {
  return Boolean(table) && !NON_TABLE_SCAN.test(table);
}
function relationExists(db, name) {
  const row = db.prepare(`SELECT 1 AS o FROM sqlite_master WHERE type IN ('table','view') AND name = ?
       UNION ALL
       SELECT 1 AS o FROM sqlite_temp_master WHERE type IN ('table','view') AND name = ?
       LIMIT 1`).get(name, name);
  return Boolean(row);
}
function resolveSchemaTable(db, name) {
  if (relationExists(db, name))
    return { table: name };
  const dot = name.indexOf(".");
  if (dot > 0) {
    const schema = name.slice(0, dot);
    const bare = name.slice(dot + 1);
    if (bare && /^(main|temp)$/i.test(schema) && relationExists(db, bare)) {
      return { table: bare };
    }
  }
  return { skipped: `no such table/view '${name}'` };
}
function resolveRelation(name, aliases) {
  const key = name.toLowerCase();
  if (aliases.has(key)) {
    const base = aliases.get(key);
    if (base === "")
      return { skipReason: `subquery/virtual alias '${name}'` };
    return { table: base };
  }
  if (!isRealTableName(name))
    return { skipReason: `non-table relation '${name}'` };
  return { table: name };
}
function measuredTableCount(db, table) {
  const resolved = resolveSchemaTable(db, table);
  if (resolved.skipped || !resolved.table) {
    return { count: 0, skipped: resolved.skipped ?? `no such table/view '${table}'` };
  }
  const row = db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(resolved.table)}`).get();
  return { count: Number(row?.c ?? 0), table: resolved.table };
}
function measureRowsRead(db, plan, resultRows, aliases = new Map) {
  const scanned = new Set;
  const searched = new Set;
  const skipped = [];
  for (const step of plan) {
    if (!step.table)
      continue;
    const resolved = resolveRelation(step.table, aliases);
    if (resolved.skipReason) {
      skipped.push(resolved.skipReason);
      continue;
    }
    const table = resolved.table;
    if (step.kind === "SCAN")
      scanned.add(table);
    if (step.kind === "SEARCH")
      searched.add(table);
  }
  if (scanned.size > 0) {
    let total = 0;
    const physical = new Set;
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
      skipped
    };
  }
  const physicalSearch = new Set;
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
    skipped
  };
}
function integerPrimaryKey(db, table) {
  const keys = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().filter((c) => Number(c.pk) > 0);
  const only = keys.length === 1 ? keys[0] : undefined;
  return only && /^integer$/i.test(String(only.type)) ? String(only.name) : undefined;
}
function xrayQuery(db, sql, params = []) {
  assertSelectOnly(sql);
  const aliases = extractTableAliases(sql);
  const planRows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  const plan = parseExplainQueryPlan(planRows);
  const resultRows = db.prepare(sql).all(...params);
  const measured = measureRowsRead(db, plan, resultRows.length, aliases);
  const whereColumns = extractWhereColumns(sql);
  const orderByColumns = extractOrderByColumns(sql);
  const selectStarNoLimit = hasSelectStarNoLimit(sql);
  const findings = [];
  for (const msg of measured.skipped) {
    findings.push({ code: "SKIPPED_RELATION", message: msg });
  }
  if (measured.scannedTables.length > 0) {
    findings.push({
      code: "FULL_SCAN",
      message: `Full table SCAN on ${measured.scannedTables.join(", ")} (measured rows_read=${measured.rows_read})`
    });
  }
  if (measured.scannedTables.length > 0 && whereColumns.length > 0) {
    findings.push({
      code: "UNINDEXED_WHERE",
      message: `WHERE columns may be unindexed: ${whereColumns.join(", ")}`,
      columns: whereColumns
    });
  }
  const indexCols = new Set;
  for (const step of plan) {
    if (step.kind === "SEARCH" && step.indexColumns) {
      for (const c of step.indexColumns) {
        indexCols.add(c.toLowerCase());
        if (c.toLowerCase() === "rowid") {
          for (const table of measured.searchedTables) {
            const key = integerPrimaryKey(db, table);
            if (key)
              indexCols.add(key.toLowerCase());
          }
        }
      }
    }
  }
  const residual = whereColumns.filter((c) => !indexCols.has(c.toLowerCase()));
  const residualFilter = measured.scannedTables.length === 0 && measured.searchedTables.length > 0 && indexCols.size > 0 && residual.length > 0;
  if (residualFilter) {
    findings.push({
      code: "RESIDUAL_FILTER",
      message: `SEARCH uses index but residual unindexed WHERE filters remain: ${residual.join(", ")} \u2014 rows_read is a lower bound`,
      columns: residual
    });
  }
  const searches = plan.filter((p) => p.kind === "SEARCH").length;
  const partialCount = searches > 0 && (searches > 1 || measured.scannedTables.length > 0 || collapsesRows(sql, plan.some((p) => p.usesTempBTree)));
  if (partialCount) {
    findings.push({
      code: "PARTIAL_COUNT",
      message: "Index probes read more rows than this count shows (join, sorted LIMIT, OFFSET, DISTINCT or aggregate) \u2014 rows_read is a lower bound"
    });
  }
  const hasTempOrder = plan.some((p) => p.usesTempBTree);
  if (hasTempOrder) {
    findings.push({
      code: "TEMP_B_TREE",
      message: "Plan uses TEMP B-TREE (often unindexed ORDER BY)",
      columns: orderByColumns
    });
  }
  if (orderByColumns.length > 0 && (measured.scannedTables.length > 0 || hasTempOrder)) {
    findings.push({
      code: "UNINDEXED_ORDER_BY",
      message: `ORDER BY columns may be unindexed: ${orderByColumns.join(", ")}`,
      columns: orderByColumns
    });
  }
  if (selectStarNoLimit) {
    findings.push({
      code: "SELECT_STAR_NO_LIMIT",
      message: "SELECT * without LIMIT \u2014 unbounded result payload risk"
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
    searchedTables: measured.searchedTables
  };
}

// src/index-synth.ts
var IDENT_TOKEN2 = String.raw`(?:"(?:[^"]|"")*"|` + "`[^`]*`" + String.raw`|\[[^\]]*\]|\w+)`;
function extractPrimaryTable(sql) {
  const cleaned = outerQuerySql(sql);
  const re = new RegExp(String.raw`\bFROM\s+(?:(${IDENT_TOKEN2})\.)?(${IDENT_TOKEN2})`, "gi");
  const matches = [...cleaned.matchAll(re)];
  const last = matches[matches.length - 1];
  if (!last?.[2])
    return;
  return unwrapIdent(last[2]);
}
function unique(cols) {
  const seen = new Set;
  const out = [];
  for (const c of cols) {
    const key = c.toLowerCase();
    if (seen.has(key))
      continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}
function shortHash(s) {
  let h = 2166136261;
  for (let i = 0;i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 6);
}
function buildIndexName(table, columns) {
  const base = `idx_${table}_${columns.join("_")}`;
  if (base.length <= 60)
    return base;
  return `${base.slice(0, 53)}_${shortHash(base)}`;
}
function assertIndexDdl(sql) {
  const trimmed = sql.trim();
  if (!/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(trimmed)) {
    throw new Error("index candidate must be CREATE [UNIQUE] INDEX \u2026");
  }
  if (trimmed.includes(";")) {
    throw new Error("index candidate must not contain ';' statement separators");
  }
}
function tableColumnNames(db, table) {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all();
  return new Set(rows.map((r) => String(r.name ?? "")).filter(Boolean).map((n) => n.toLowerCase()));
}
function filterExistingColumns(db, table, columns) {
  if (!db)
    return columns;
  const existing = tableColumnNames(db, table);
  return columns.filter((c) => existing.has(c.toLowerCase()));
}
function synthesizeIndexes(sql, preferredTable, db) {
  if (hasLeadingWildcardLike(sql) || hasOrWhere(sql)) {
    return [];
  }
  const table = preferredTable ?? extractPrimaryTable(sql);
  if (!table)
    return [];
  if (extractCteNames(sql).has(table.toLowerCase()))
    return [];
  const aliases = extractTableAliases(sql);
  const tableKey = table.toLowerCase();
  const forTable = (ref) => {
    if (!ref.table)
      return true;
    const resolved = aliases.get(ref.table.toLowerCase()) ?? ref.table;
    return resolved.toLowerCase() === tableKey;
  };
  const whereRefs = extractWhereColumnRefs(sql).filter(forTable);
  const orderRefs = extractOrderByColumnRefs(sql).filter(forTable);
  const whereCols = unique(whereRefs.map((r) => r.column));
  const orderCols = unique(orderRefs.map((r) => r.column));
  let columns = unique([...whereCols, ...orderCols]);
  columns = filterExistingColumns(db, table, columns);
  if (columns.length === 0)
    return [];
  const name = buildIndexName(table, columns);
  const colList = columns.map((c) => quoteIdent(c)).join(", ");
  const reasons = [];
  const keptWhere = whereCols.filter((c) => columns.some((x) => x.toLowerCase() === c.toLowerCase()));
  const keptOrder = orderCols.filter((c) => columns.some((x) => x.toLowerCase() === c.toLowerCase()));
  if (keptWhere.length)
    reasons.push(`WHERE ${keptWhere.join(", ")}`);
  if (keptOrder.length)
    reasons.push(`ORDER BY ${keptOrder.join(", ")}`);
  return [
    {
      table,
      columns,
      sql: `CREATE INDEX IF NOT EXISTS ${quoteIdent(name)} ON ${quoteIdent(table)} (${colList})`,
      reason: reasons.join("; ")
    }
  ];
}
function verifyIndex(db, sql, params = [], candidate, options = {}) {
  const before = xrayQuery(db, sql, params);
  let index = candidate ?? synthesizeIndexes(sql, before.scannedTables[0], db)[0];
  if (!index) {
    throw new Error("No index candidate could be synthesized from SQL");
  }
  assertIndexDdl(index.sql);
  const existing = tableColumnNames(db, index.table);
  const missing = index.columns.filter((c) => !existing.has(c.toLowerCase()));
  if (missing.length > 0) {
    if (candidate) {
      throw new Error(`index columns not on table ${index.table}: ${missing.join(", ")}`);
    }
    const filtered = filterExistingColumns(db, index.table, index.columns);
    if (filtered.length === 0) {
      throw new Error(`index columns not on table ${index.table}: ${missing.join(", ")}`);
    }
    index = synthesizeIndexes(sql, index.table, db)[0];
    assertIndexDdl(index.sql);
  }
  db.exec("SAVEPOINT rowguard_verify");
  try {
    db.exec(index.sql);
    const after = xrayQuery(db, sql, params);
    const delta = before.rows_read - after.rows_read;
    const pct = before.rows_read > 0 ? delta / before.rows_read * 100 : 0;
    return {
      before,
      after,
      index,
      rows_read_delta: delta,
      rows_read_reduction_pct: pct,
      est_usd_before: estUsd(before.rows_read),
      est_usd_after: estUsd(after.rows_read),
      verified: after.rows_read < before.rows_read && after.scannedTables.length === 0
    };
  } finally {
    if (!options.keepIndex) {
      try {
        db.exec("ROLLBACK TO rowguard_verify");
      } catch {}
    }
    try {
      db.exec("RELEASE rowguard_verify");
    } catch {}
  }
}

// src/sqlite.ts
function isBun() {
  return typeof globalThis.Bun !== "undefined";
}
async function openSqlite(filename = ":memory:", options = {}) {
  const readonly = options.readonly === true;
  if (isBun()) {
    const { Database } = await import("bun:sqlite");
    const mode = readonly ? { readonly: true } : { readwrite: true, create: true };
    return new Database(filename, mode);
  }
  const { DatabaseSync } = await import("node:sqlite");
  return new DatabaseSync(filename, { readOnly: readonly });
}

// src/watch.ts
var CLOUDFLARE_GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
var QUERIES_MAX_WINDOW_MS = 7 * 86400000;
function queriesWindowStart(since, until) {
  return new Date(Math.max(since.getTime(), until.getTime() - QUERIES_MAX_WINDOW_MS));
}
var queriesGql = (limit) => `query RowguardD1Queries($accountTag: string, $filter: ZoneWorkersRequestsFilter_InputObject) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1QueriesAdaptiveGroups(limit: ${limit}, filter: $filter, orderBy: [sum_rowsRead_DESC]) {
        count
        sum { rowsRead rowsReturned rowsWritten queryDurationMs }
        dimensions { query databaseId }
      }
    }
  }
}`;
var DATABASES_GQL = `query RowguardD1Databases($accountTag: string, $filter: ZoneWorkersRequestsFilter_InputObject) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1AnalyticsAdaptiveGroups(limit: 10000, filter: $filter, orderBy: [sum_rowsRead_DESC]) {
        sum { rowsRead rowsWritten readQueries writeQueries }
        dimensions { databaseId }
      }
    }
  }
}`;
function floorHour(d) {
  return new Date(Math.floor(d.getTime() / 3600000) * 3600000);
}
function windowFilter(req) {
  return {
    AND: [
      {
        datetimeHour_geq: floorHour(req.since).toISOString(),
        datetimeHour_leq: req.until.toISOString(),
        ...req.databaseId ? { databaseId: req.databaseId } : {}
      }
    ]
  };
}
function buildD1UsageRequests(req) {
  const limit = req.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1e4) {
    throw new Error(`limit must be an integer from 1 to 10000 (got ${limit})`);
  }
  if (!(req.since.getTime() < req.until.getTime())) {
    throw new Error("since must be before until");
  }
  const filter = windowFilter(req);
  const queriesFilter = windowFilter({ ...req, since: queriesWindowStart(req.since, req.until) });
  return {
    queries: { query: queriesGql(limit), variables: { accountTag: req.accountId, filter: queriesFilter } },
    databases: { query: DATABASES_GQL, variables: { accountTag: req.accountId, filter } }
  };
}
function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
function rec(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
}
function groups(body, dataset) {
  const root = rec(body);
  const errors = root.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const msg = errors.map((e) => String(rec(e).message ?? "unknown error")).join("; ");
    throw new Error(`Cloudflare GraphQL error: ${msg}`);
  }
  const accounts = rec(rec(root.data).viewer).accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new Error("Cloudflare GraphQL response has no account (check the account ID and token scope)");
  }
  const rows = rec(accounts[0])[dataset];
  return Array.isArray(rows) ? rows.map(rec) : [];
}
function parseD1QueryStats(body) {
  return groups(body, "d1QueriesAdaptiveGroups").flatMap((row) => {
    const dims = rec(row.dimensions);
    const sum = rec(row.sum);
    const query = typeof dims.query === "string" ? dims.query : "";
    if (!query)
      return [];
    return [
      {
        databaseId: typeof dims.databaseId === "string" ? dims.databaseId : null,
        query,
        runs: num(row.count),
        rowsRead: num(sum.rowsRead),
        rowsReturned: num(sum.rowsReturned),
        rowsWritten: num(sum.rowsWritten),
        durationMs: num(sum.queryDurationMs)
      }
    ];
  });
}
function parseD1DatabaseStats(body) {
  return groups(body, "d1AnalyticsAdaptiveGroups").flatMap((row) => {
    const dims = rec(row.dimensions);
    const sum = rec(row.sum);
    if (typeof dims.databaseId !== "string" || !dims.databaseId)
      return [];
    return [
      {
        databaseId: dims.databaseId,
        rowsRead: num(sum.rowsRead),
        rowsWritten: num(sum.rowsWritten),
        readQueries: num(sum.readQueries),
        writeQueries: num(sum.writeQueries)
      }
    ];
  });
}
async function postGraphql(doFetch, endpoint, apiToken, body) {
  const res = await doFetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Cloudflare GraphQL HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Cloudflare GraphQL returned non-JSON");
  }
}
async function fetchD1Usage(req) {
  if (!req.accountId)
    throw new Error("accountId is required");
  if (!req.apiToken)
    throw new Error("apiToken is required");
  const bodies = buildD1UsageRequests(req);
  const doFetch = req.fetch ?? fetch;
  const endpoint = req.endpoint ?? CLOUDFLARE_GRAPHQL_ENDPOINT;
  const [q, d] = await Promise.all([
    postGraphql(doFetch, endpoint, req.apiToken, bodies.queries),
    postGraphql(doFetch, endpoint, req.apiToken, bodies.databases)
  ]);
  const queriesSince = queriesWindowStart(req.since, req.until);
  return {
    since: req.since.toISOString(),
    until: req.until.toISOString(),
    ...queriesSince.getTime() > req.since.getTime() ? { queriesSince: queriesSince.toISOString() } : {},
    queries: parseD1QueryStats(q),
    databases: parseD1DatabaseStats(d)
  };
}
function short(sql, max = 120) {
  const flat = sql.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}\u2026` : flat;
}
function fmt(n) {
  return Math.round(n).toLocaleString("en-US");
}
function assertLimit(name, v) {
  if (v !== undefined && (!Number.isFinite(v) || v < 0)) {
    throw new Error(`${name} must be a non-negative finite number (got ${v})`);
  }
}
function evaluateD1Usage(usage, t) {
  assertLimit("maxRowsReadPerRun", t.maxRowsReadPerRun);
  assertLimit("maxRowsReadPerQuery", t.maxRowsReadPerQuery);
  assertLimit("maxRowsReadPerDatabase", t.maxRowsReadPerDatabase);
  assertLimit("maxReadPerReturnedRatio", t.maxReadPerReturnedRatio);
  assertLimit("ratioMinRowsRead", t.ratioMinRowsRead);
  const ratioFloor = t.ratioMinRowsRead ?? 1e4;
  const out = [];
  for (const q of usage.queries) {
    const base = { databaseId: q.databaseId, query: q.query, rows_read: q.rowsRead, est_usd: estUsd(q.rowsRead) };
    const sql = short(q.query);
    if (t.maxRowsReadPerRun !== undefined && q.runs > 0) {
      const perRun = q.rowsRead / q.runs;
      if (perRun > t.maxRowsReadPerRun) {
        out.push({
          ...base,
          kind: "rows_per_run",
          reported: perRun,
          limit: t.maxRowsReadPerRun,
          message: `${fmt(perRun)} rows read per run (limit ${fmt(t.maxRowsReadPerRun)}, ${fmt(q.runs)} runs): ${sql}`
        });
      }
    }
    if (t.maxRowsReadPerQuery !== undefined && q.rowsRead > t.maxRowsReadPerQuery) {
      out.push({
        ...base,
        kind: "query_rows_total",
        reported: q.rowsRead,
        limit: t.maxRowsReadPerQuery,
        message: `${fmt(q.rowsRead)} rows read in window (limit ${fmt(t.maxRowsReadPerQuery)}): ${sql}`
      });
    }
    if (t.maxReadPerReturnedRatio !== undefined && q.rowsRead >= ratioFloor) {
      const ratio = q.rowsRead / Math.max(1, q.rowsReturned);
      if (ratio > t.maxReadPerReturnedRatio) {
        out.push({
          ...base,
          kind: "read_per_returned",
          reported: ratio,
          limit: t.maxReadPerReturnedRatio,
          message: `reads ${fmt(ratio)} rows per row returned (limit ${fmt(t.maxReadPerReturnedRatio)}): ${sql}`
        });
      }
    }
  }
  if (t.maxRowsReadPerDatabase !== undefined) {
    for (const d of usage.databases) {
      if (d.rowsRead > t.maxRowsReadPerDatabase) {
        out.push({
          kind: "database_rows_total",
          databaseId: d.databaseId,
          reported: d.rowsRead,
          limit: t.maxRowsReadPerDatabase,
          rows_read: d.rowsRead,
          est_usd: estUsd(d.rowsRead),
          message: `database ${d.databaseId}: ${fmt(d.rowsRead)} rows read in window (limit ${fmt(t.maxRowsReadPerDatabase)})`
        });
      }
    }
  }
  return out.sort((a, b) => b.rows_read - a.rows_read);
}
function formatWatchAlert(usage, findings) {
  const clamp = usage.queriesSince ? ` Statements cover ${usage.queriesSince} \u2192 ${usage.until} (Cloudflare's 7-day limit).` : "";
  if (findings.length === 0)
    return `rowguard watch: no D1 thresholds crossed (${usage.since} \u2192 ${usage.until}).${clamp}`;
  const lines = [
    `rowguard watch: ${findings.length} D1 threshold(s) crossed (${usage.since} \u2192 ${usage.until}).${clamp}`,
    "Row counts reported by Cloudflare analytics; est_usd is parametric ($0.001 / 1M rows read), not billing."
  ];
  for (const f of findings) {
    lines.push(`- [${f.kind}] ${f.message} (est_usd $${f.est_usd.toFixed(4)})`);
  }
  return lines.join(`
`);
}
function parseWebhookUrl(webhookUrl) {
  let url;
  try {
    url = new URL(webhookUrl);
  } catch {
    throw new Error("webhook URL is not a valid URL");
  }
  if (url.protocol !== "https:")
    throw new Error("webhook URL must use https");
  return url;
}
async function sendWatchAlert(webhookUrl, usage, findings, doFetch = fetch) {
  const url = parseWebhookUrl(webhookUrl);
  const text = formatWatchAlert(usage, findings);
  const res = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, content: text.slice(0, 2000), since: usage.since, until: usage.until, findings })
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`webhook HTTP ${res.status}`);
  }
}
function parseWindow(raw) {
  const m = /^(\d+)(h|d)$/.exec(raw.trim());
  if (!m)
    throw new Error(`window must look like 6h or 7d (got ${raw})`);
  const ms = Number(m[1]) * (m[2] === "h" ? 3600000 : 86400000);
  if (ms < 3600000 || ms > 31 * 86400000)
    throw new Error(`window must be between 1h and 31d (got ${raw})`);
  return ms;
}

// src/watch-xray.ts
function placeholderCount(sql) {
  const stripped = stripSqlCommentsAndStrings(sql);
  let bare = 0;
  let numbered = 0;
  for (const m of stripped.matchAll(/\?(\d+)?/g)) {
    if (m[1] === undefined)
      bare += 1;
    else
      numbered = Math.max(numbered, Number(m[1]));
  }
  return Math.max(bare, numbered);
}
function watchParams(sql) {
  const stripped = stripSqlCommentsAndStrings(sql);
  const params = new Array(placeholderCount(sql)).fill(null);
  let bare = 0;
  for (const m of stripped.matchAll(/\?(\d+)?/g)) {
    const i = m[1] === undefined ? bare++ : Number(m[1]) - 1;
    const before = stripped.slice(0, m.index);
    if (/\b(?:LIMIT|OFFSET)\s*$/i.test(before) || /\bLIMIT\s+[^,]+,\s*$/i.test(before))
      params[i] = -1;
  }
  return params;
}
function xrayWatchFindings(db, findings) {
  const seen = new Set;
  const out = [];
  for (const f of findings) {
    if (f.query === undefined || seen.has(f.query))
      continue;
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
function formatWatchXray(items) {
  if (items.length === 0)
    return "";
  const lines = ["", "xray on the local copy (placeholders bound to NULL, LIMIT/OFFSET to -1; rows_read is this copy's, not production's):"];
  for (const item of items) {
    lines.push(`- ${item.query.replace(/\s+/g, " ").trim().slice(0, 120)}`);
    if (item.skipped) {
      lines.push(`    skipped: ${item.skipped}`);
      continue;
    }
    for (const step of item.xray?.plan ?? [])
      lines.push(`    plan: ${step.detail}`);
    lines.push(`    measured rows_read (local): ${item.xray?.rows_read ?? 0}`);
    if (item.index) {
      lines.push(`    candidate (unverified): ${item.index.sql}`);
      lines.push("    check: verifyIndex() on the copy with real params, or create it and re-run rowguard xray --param \u2026");
    }
  }
  return lines.join(`
`);
}

// src/cli.ts
var DEMO_SQL = "SELECT id, user_id, status, amount_cents FROM orders WHERE user_id = ? AND status = ? ORDER BY created_at DESC";
function printHelp() {
  console.log(`rowguard \u2014 D1 / DO SQLite row-read X-ray, verified index synth, analytics watch

Usage:
  rowguard demo [--rows N] [--user-id N] [--status paid|pending]
  rowguard xray --db PATH --sql SQL [--param V ...] [--fail-on-scan] [--max-rows N]
  rowguard watch [--account ID] [--database ID] [--since 24h] [--limit N]
                 [--max-rows-per-run N] [--max-read-ratio N]
                 [--max-rows-per-query N] [--max-rows-per-db N]
                 [--webhook https://\u2026] [--json] [--xray-db PATH]
  rowguard help

Commands:
  demo   Seed a realistic orders table, X-ray an unindexed query, synthesize
         CREATE INDEX, re-measure, and prove the rows_read drop.
  xray   Run EXPLAIN QUERY PLAN + measured rows_read on an existing SQLite file.
         Exit 2 when --fail-on-scan trips or --max-rows is exceeded (CI gate).
  watch  Read rows read per statement and per database from Cloudflare's D1
         analytics (GraphQL API) and flag what crosses a threshold. Exit 2 when
         anything does; --webhook also posts the alert. Needs
         CLOUDFLARE_API_TOKEN (Account Analytics Read) and --account or
         CLOUDFLARE_ACCOUNT_ID. Defaults: --max-rows-per-run 100000,
         --max-read-ratio 1000; the window totals are off unless set.
         --xray-db PATH X-rays each flagged statement on a local copy
         (placeholders bound to NULL) and proposes an unverified index.

Notes:
  rows_read is measured on the live DB (COUNT(*) for SCANs). est_usd is a
  parametric projection at $0.001 / 1M rows read \u2014 not measured billing.
  SEARCH with residual WHERE filters, joins or aggregates marks rows_read as a lower bound.
  watch figures are reported by Cloudflare analytics (per-statement ones are
  sampled estimates) and arrive minutes late; the breaker is the in-request stop.
`);
}
var VALUE_FLAGS = new Set([
  "db",
  "sql",
  "param",
  "rows",
  "user-id",
  "status",
  "max-rows",
  "account",
  "database",
  "since",
  "limit",
  "max-rows-per-run",
  "max-read-ratio",
  "max-rows-per-query",
  "max-rows-per-db",
  "webhook",
  "xray-db"
]);
var COMMAND_FLAGS = {
  demo: ["rows", "user-id", "status"],
  xray: ["db", "sql", "param", "fail-on-scan", "max-rows"],
  watch: [
    "account",
    "database",
    "since",
    "limit",
    "max-rows-per-run",
    "max-read-ratio",
    "max-rows-per-query",
    "max-rows-per-db",
    "webhook",
    "json",
    "xray-db"
  ]
};
function assertKnownFlag(cmd, key) {
  const known = COMMAND_FLAGS[cmd];
  if (known && !known.includes(key))
    throw new Error(`unknown flag for ${cmd}: --${key}`);
}
function parseArgs(argv) {
  const [cmd = "help", ...rest] = argv;
  const flags = {};
  const params = [];
  for (let i = 0;i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        const key = a.slice(2, eq);
        const val = a.slice(eq + 1);
        assertKnownFlag(cmd, key);
        if (!VALUE_FLAGS.has(key))
          throw new Error(`--${key} does not take a value`);
        if (val === "" && key !== "param")
          throw new Error(`missing value for --${key}`);
        if (key === "param")
          params.push(val);
        else
          flags[key] = val;
        continue;
      }
      const key = a.slice(2);
      assertKnownFlag(cmd, key);
      if (VALUE_FLAGS.has(key)) {
        const next = rest[i + 1];
        if (next === undefined) {
          throw new Error(`missing value for --${key}`);
        }
        i++;
        if (key === "param")
          params.push(next);
        else
          flags[key] = next;
      } else {
        flags[key] = true;
      }
    } else if (COMMAND_FLAGS[cmd]) {
      throw new Error(`unexpected argument: ${a}`);
    }
  }
  return { cmd, flags, params };
}
function fmtUsd(n) {
  if (n === 0)
    return "$0";
  if (n < 0.000001)
    return `$${n.toExponential(2)}`;
  if (n < 0.01)
    return `$${n.toFixed(6)}`;
  return `$${n.toFixed(4)}`;
}
function fmtInt(n) {
  return n.toLocaleString("en-US");
}
function requirePositiveInt(raw, flag, fallback) {
  if (raw === undefined || raw === true)
    return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer (got ${String(raw)})`);
  }
  return n;
}
function requireNonNegativeInt(raw, flag, fallback) {
  if (raw === undefined || raw === true)
    return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative integer (got ${String(raw)})`);
  }
  return n;
}
function requireFiniteNumber(raw, flag, fallback) {
  if (raw === undefined || raw === true)
    return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${flag} must be a finite number (got ${String(raw)})`);
  }
  return n;
}
async function runDemo(flags) {
  const rows = requirePositiveInt(flags.rows, "--rows", 1e5);
  const userId = requireFiniteNumber(flags["user-id"], "--user-id", 7);
  const status = String(flags.status ?? "paid");
  console.log(`rowguard demo \u2014 seeding orders with ${fmtInt(rows)} rows\u2026`);
  const db = await openSqlite(":memory:");
  try {
    db.exec(`
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    const insert = db.prepare("INSERT INTO orders (user_id, status, amount_cents, created_at) VALUES (?, ?, ?, ?)");
    const started = Date.now();
    db.exec("BEGIN");
    for (let i = 0;i < rows; i++) {
      const uid = i % 500;
      const st = Math.floor(i / 500) % 2 === 0 ? "paid" : "pending";
      insert.run(uid, st, 1000 + i % 5000, `2024-01-${String(i % 28 + 1).padStart(2, "0")}`);
    }
    db.exec("COMMIT");
    console.log(`seeded in ${Date.now() - started}ms
`);
    const params = [userId, status];
    console.log(`query: ${DEMO_SQL}`);
    console.log(`params: user_id=${userId} status=${status}
`);
    console.log("\u2500\u2500 before (unindexed) \u2500\u2500");
    const before = xrayQuery(db, DEMO_SQL, params);
    for (const step of before.plan) {
      console.log(`  plan: ${step.detail}`);
    }
    for (const f of before.findings) {
      console.log(`  finding: [${f.code}] ${f.message}`);
    }
    console.log(`  measured rows_read: ${fmtInt(before.rows_read)}`);
    console.log(`  result_rows:        ${fmtInt(before.result_rows)}`);
    console.log(`  est_usd (parametric, this query): ${fmtUsd(before.est_usd)}`);
    const scale1m = projectRowsAtScale(before.rows_read, 1e6);
    console.log(`  est_usd @ 1M identical queries (parametric): ${fmtUsd(estUsd(scale1m))}`);
    console.log(`
\u2500\u2500 synthesize + verify \u2500\u2500`);
    const report = verifyIndex(db, DEMO_SQL, params);
    console.log(`  ${report.index.sql}`);
    console.log(`  reason: ${report.index.reason}`);
    console.log(`
\u2500\u2500 after (indexed) \u2500\u2500`);
    for (const step of report.after.plan) {
      console.log(`  plan: ${step.detail}`);
    }
    console.log(`  measured rows_read: ${fmtInt(report.after.rows_read)}`);
    console.log(`  result_rows:        ${fmtInt(report.after.result_rows)}`);
    console.log(`  est_usd (parametric, this query): ${fmtUsd(report.est_usd_after)}`);
    console.log(`  rows_read reduction: ${report.rows_read_reduction_pct.toFixed(2)}% ` + `(${fmtInt(report.before.rows_read)} \u2192 ${fmtInt(report.after.rows_read)})`);
    console.log(`  verified: ${report.verified ? "yes" : "no"}`);
    if (!report.verified || report.rows_read_reduction_pct <= 99) {
      console.error(`
ERROR: expected verified >99% rows_read drop, got verified=${report.verified} pct=${report.rows_read_reduction_pct.toFixed(2)}%`);
      process.exitCode = 1;
      return;
    }
    console.log(`
OK \u2014 index cut measured rows_read by >99%.`);
  } finally {
    db.close();
  }
}
async function runXray(flags, params) {
  const dbPath = String(flags.db ?? "");
  const sql = String(flags.sql ?? "");
  if (!dbPath || !sql) {
    console.error("rowguard xray requires --db PATH and --sql SQL");
    process.exitCode = 1;
    return;
  }
  if (!existsSync(dbPath)) {
    console.error(`rowguard xray: database not found: ${dbPath}`);
    process.exitCode = 1;
    return;
  }
  const db = await openSqlite(dbPath, { readonly: true });
  try {
    const result = xrayQuery(db, sql, params);
    console.log(JSON.stringify(result, null, 2));
    let gateFailed = false;
    const skippedScan = result.plan.some((p) => p.kind === "SCAN") && result.findings.some((f) => f.code === "SKIPPED_RELATION");
    if (flags["fail-on-scan"] && (result.scannedTables.length > 0 || skippedScan)) {
      const target = result.scannedTables.length > 0 ? result.scannedTables.join(", ") : "unresolved SCAN relation";
      console.error(`CI gate: --fail-on-scan tripped on SCAN of ${target}`);
      gateFailed = true;
    }
    if (flags["max-rows"] !== undefined && flags["max-rows"] !== true) {
      const maxRows = requireNonNegativeInt(flags["max-rows"], "--max-rows", 0);
      if (result.rows_read > maxRows) {
        console.error(`CI gate: --max-rows ${maxRows} exceeded (rows_read=${result.rows_read})`);
        gateFailed = true;
      }
    }
    if (gateFailed)
      process.exitCode = 2;
  } finally {
    db.close();
  }
}
function optionalNonNegative(raw, flag) {
  if (raw === undefined)
    return;
  return requireNonNegativeInt(raw, flag, 0);
}
async function runWatch(flags, env = process.env, doFetch = fetch) {
  const apiToken = env.CLOUDFLARE_API_TOKEN ?? "";
  const accountId = String(flags.account ?? env.CLOUDFLARE_ACCOUNT_ID ?? "");
  if (!apiToken) {
    throw new Error("rowguard watch needs CLOUDFLARE_API_TOKEN (Account Analytics Read)");
  }
  if (!accountId)
    throw new Error("rowguard watch needs --account ID or CLOUDFLARE_ACCOUNT_ID");
  const xrayDb = typeof flags["xray-db"] === "string" ? flags["xray-db"] : undefined;
  if (xrayDb !== undefined && !existsSync(xrayDb))
    throw new Error(`rowguard watch: --xray-db not found: ${xrayDb}`);
  if (flags.webhook !== undefined) {
    if (typeof flags.webhook !== "string")
      throw new Error("--webhook needs an https URL");
    parseWebhookUrl(flags.webhook);
  }
  const windowMs = parseWindow(String(flags.since ?? "24h"));
  const until = new Date;
  const since = new Date(until.getTime() - windowMs);
  const thresholds = {
    maxRowsReadPerRun: optionalNonNegative(flags["max-rows-per-run"], "--max-rows-per-run") ?? 1e5,
    maxReadPerReturnedRatio: optionalNonNegative(flags["max-read-ratio"], "--max-read-ratio") ?? 1000,
    maxRowsReadPerQuery: optionalNonNegative(flags["max-rows-per-query"], "--max-rows-per-query"),
    maxRowsReadPerDatabase: optionalNonNegative(flags["max-rows-per-db"], "--max-rows-per-db")
  };
  const usage = await fetchD1Usage({
    accountId,
    apiToken,
    since,
    until,
    databaseId: typeof flags.database === "string" ? flags.database : undefined,
    limit: requirePositiveInt(flags.limit, "--limit", 50),
    fetch: doFetch
  });
  const findings = evaluateD1Usage(usage, thresholds);
  let xray = [];
  if (xrayDb !== undefined && findings.length > 0) {
    const db = await openSqlite(xrayDb, { readonly: true });
    try {
      xray = xrayWatchFindings(db, findings);
    } finally {
      db.close();
    }
  }
  if (flags.json) {
    console.log(JSON.stringify({ since: usage.since, until: usage.until, thresholds, findings, xray, usage }, null, 2));
  } else {
    console.log(formatWatchAlert(usage, findings) + formatWatchXray(xray));
  }
  if (findings.length > 0) {
    if (typeof flags.webhook === "string")
      await sendWatchAlert(flags.webhook, usage, findings, doFetch);
    process.exitCode = 2;
  }
}
async function main() {
  try {
    const { cmd, flags, params } = parseArgs(process.argv.slice(2));
    switch (cmd) {
      case "demo":
        await runDemo(flags);
        break;
      case "xray":
        await runXray(flags, params);
        break;
      case "watch":
        await runWatch(flags);
        break;
      case "help":
      case "--help":
      case "-h":
        printHelp();
        break;
      default:
        console.error(`unknown command: ${cmd}`);
        printHelp();
        process.exitCode = 1;
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
await main();

//# debugId=44469B954726F42464756E2164756E21
