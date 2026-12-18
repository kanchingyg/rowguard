/**
 * Thin SQLite adapter: Bun (`bun:sqlite`) preferred, Node >=22 (`node:sqlite`) fallback.
 */
export interface SqliteStatement {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Record<string, unknown>[];
}
export interface SqliteDatabase {
    exec(sql: string): void;
    prepare(sql: string): SqliteStatement;
    close(): void;
}
export interface OpenSqliteOptions {
    readonly?: boolean;
}
export declare function openSqlite(filename?: string, options?: OpenSqliteOptions): Promise<SqliteDatabase>;
//# sourceMappingURL=sqlite.d.ts.map