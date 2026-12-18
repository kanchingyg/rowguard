/**
 * Candidate covering CREATE INDEX synthesizer + empirical before/after verifier.
 */
import type { SqliteDatabase } from "./sqlite.ts";
import { type XrayResult } from "./xray.ts";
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
/** Extract primary table; supports optional schema. prefix and quoted names. */
export declare function extractPrimaryTable(sql: string): string | undefined;
export declare function buildIndexName(table: string, columns: string[]): string;
export declare function assertIndexDdl(sql: string): void;
/** Real columns on a table via PRAGMA table_info (excludes expression-index phantoms). */
export declare function tableColumnNames(db: SqliteDatabase, table: string): Set<string>;
export declare function synthesizeIndexes(sql: string, preferredTable?: string, db?: SqliteDatabase): IndexCandidate[];
export declare function verifyIndex(db: SqliteDatabase, sql: string, params?: unknown[], candidate?: IndexCandidate, options?: VerifyIndexOptions): VerifyReport;
//# sourceMappingURL=index-synth.d.ts.map