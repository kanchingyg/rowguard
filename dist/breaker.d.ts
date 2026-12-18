/**
 * rowguard/breaker — zero-dependency synchronous row-read circuit breaker.
 *
 * Scope: per-query / per-request / per-isolate. Not a Cloudflare account spend cap.
 * Trips after a query is read; in throw mode a spent request budget refuses later queries.
 * Dual-licensed: MIT OR Apache-2.0 (see LICENSE + LICENSE-APACHE).
 *
 * resetRequest() is for single-flight / tests only — prefer createRowGuard() per request.
 */
export type RowGuardMode = "throw" | "warn";
export type RowGuardScope = "query" | "request";
export interface RowGuardTripInfo {
    scope: RowGuardScope;
    rowsRead: number;
    limit: number;
    sql?: string;
    requestRowsRead: number;
}
export interface RowGuardOptions {
    maxRowsPerQuery?: number;
    maxRowsPerRequest?: number;
    mode?: RowGuardMode;
    onTrip?: (info: RowGuardTripInfo) => void;
}
export declare class RowGuardTripError extends Error {
    readonly name = "RowGuardTripError";
    readonly scope: RowGuardScope;
    readonly rowsRead: number;
    readonly limit: number;
    readonly sql?: string;
    readonly requestRowsRead: number;
    constructor(info: RowGuardTripInfo);
}
export interface RowGuard {
    wrapD1<T extends D1Like>(db: T): T;
    wrapSqlStorage<T extends SqlStorageLike>(sql: T): T;
    /** Single-flight / test-only. Prefer a fresh createRowGuard() per request. */
    resetRequest(): void;
    getRequestRowsRead(): number;
}
export interface D1MetaLike {
    rows_read?: number;
}
export interface D1ResultLike {
    meta?: D1MetaLike;
    results?: unknown[];
    success?: boolean;
}
export interface D1PreparedStatementLike {
    bind(...values: unknown[]): D1PreparedStatementLike;
    first(colName?: string): Promise<unknown>;
    run(): Promise<D1ResultLike>;
    all(): Promise<D1ResultLike>;
    /**
     * Column order follows Object.keys(row). Duplicate SQL column names are not
     * preserved — prefer .all() when names may collide.
     */
    raw(options?: {
        columnNames?: boolean;
    }): Promise<unknown>;
}
export interface D1Like {
    prepare(query: string): D1PreparedStatementLike;
    batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<(D1ResultLike & {
        results?: T[];
    })[]>;
    withSession?(...args: unknown[]): D1Like;
    exec?(query: string): Promise<D1ResultLike | unknown>;
}
export interface SqlStorageCursorLike {
    readonly rowsRead: number;
    readonly rowsWritten: number;
    readonly columnNames: string[];
    next(): IteratorResult<Record<string, unknown>>;
    toArray(): Record<string, unknown>[];
    one(): Record<string, unknown>;
    raw(): IterableIterator<unknown[]>;
    [Symbol.iterator](): IterableIterator<Record<string, unknown>>;
}
export interface SqlStorageLike {
    exec(query: string, ...bindings: unknown[]): SqlStorageCursorLike;
}
export declare function createRowGuard(options?: RowGuardOptions): RowGuard;
//# sourceMappingURL=breaker.d.ts.map