/**
 * Local SQLite query-plan X-ray.
 *
 * Measured rows_read come from real COUNT(*) / result cardinality on the open DB.
 * Never invents sqlite_stat1 stats. est_usd is parametric (see pricing.ts).
 *
 * Caveat: SEARCH plans with residual unindexed WHERE predicates report rows_read
 * as a lower bound (index probe size / result cardinality), not full residual cost.
 */
import type { SqliteDatabase } from "./sqlite.ts";
export type PlanKind = "SCAN" | "SEARCH" | "OTHER";
export interface PlanStep {
    id: number;
    parent: number;
    detail: string;
    kind: PlanKind;
    table?: string;
    index?: string;
    /** Equality columns from SEARCH … (col=?) detail, when present. */
    indexColumns?: string[];
    usesTempBTree: boolean;
}
export interface XrayFinding {
    code: "FULL_SCAN" | "UNINDEXED_WHERE" | "UNINDEXED_ORDER_BY" | "SELECT_STAR_NO_LIMIT" | "TEMP_B_TREE" | "RESIDUAL_FILTER" | "SKIPPED_RELATION";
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
     * True when SEARCH used an index but WHERE has residual unindexed predicates —
     * rows_read is then a lower bound, not full residual scan cost.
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
/**
 * Strip line/block comments and SQL string literals for safer parsing.
 * Only single-quoted `'…'` literals are removed. Double-quoted `"…"`,
 * backticks, and `[…]` are SQLite identifiers and stay intact.
 */
export declare function stripSqlCommentsAndStrings(sql: string): string;
/** Unwrap `"x"` / `` `x` `` / `[x]` / bare ident; unescape doubled quotes. */
export declare function unwrapIdent(raw: string): string;
/**
 * Drop WITH … CTE prefix so WHERE/ORDER BY extractors see the outer query only.
 * Comments/strings should already be stripped (or are stripped here).
 */
export declare function outerQuerySql(sql: string): string;
/** Lowercased CTE names from a leading WITH [RECURSIVE] prefix. */
export declare function extractCteNames(sql: string): Set<string>;
export declare function assertSelectOnly(sql: string): void;
/**
 * Map alias → base table from FROM/JOIN clauses.
 * Subquery aliases map to "" (empty) so callers can skip them.
 */
export declare function extractTableAliases(sql: string): Map<string, string>;
export declare function parseExplainQueryPlan(rows: Array<Record<string, unknown>>): PlanStep[];
/** Extract WHERE column refs including optional table/alias qualifier. */
export declare function extractWhereColumnRefs(sql: string): ColumnRef[];
/** Extract simple equality / IN / BETWEEN column refs from WHERE (best-effort). */
export declare function extractWhereColumns(sql: string): string[];
/** Extract ORDER BY column refs including optional table/alias qualifier. */
export declare function extractOrderByColumnRefs(sql: string): ColumnRef[];
export declare function extractOrderByColumns(sql: string): string[];
/** True when WHERE contains a leading-wildcard LIKE '%…' (B-tree index useless). */
export declare function hasLeadingWildcardLike(sql: string): boolean;
/** Detect multi-branch OR in WHERE (best-effort; skips synthesizing OR indexes). */
export declare function hasOrWhere(sql: string): boolean;
export declare function hasSelectStarNoLimit(sql: string): boolean;
/** Quote a SQL identifier (exported for index-synth). */
export declare function quoteIdent(id: string): string;
/**
 * Resolve `main.table` / `temp.table` → bare `table` when needed.
 * Never strip attached-DB schemas (e.g. `aux.orders`) — that would miscount
 * another database's table; those become SKIPPED_RELATION instead.
 */
export declare function resolveSchemaTable(db: SqliteDatabase, name: string): {
    table?: string;
    skipped?: string;
};
/**
 * Measure rows examined for this plan on the live DB.
 * SCAN tables → COUNT(*) of that table (alias-resolved). SEARCH-only → result row count.
 */
export declare function measureRowsRead(db: SqliteDatabase, plan: PlanStep[], resultRows: number, aliases?: Map<string, string>): {
    rows_read: number;
    scannedTables: string[];
    searchedTables: string[];
    skipped: string[];
};
export declare function xrayQuery(db: SqliteDatabase, sql: string, params?: unknown[]): XrayResult;
//# sourceMappingURL=xray.d.ts.map