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

function isBun(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
}

export async function openSqlite(
  filename = ":memory:",
  options: OpenSqliteOptions = {},
): Promise<SqliteDatabase> {
  const readonly = options.readonly === true;
  if (isBun()) {
    const { Database } = await import("bun:sqlite");
    // Bun >= 1.4 rejects `{ readonly: false }` alone (SQLITE_MISUSE): name a write mode.
    const mode = readonly ? { readonly: true } : { readwrite: true, create: true };
    return new Database(filename, mode) as unknown as SqliteDatabase;
  }

  const { DatabaseSync } = await import("node:sqlite");
  return new DatabaseSync(filename, { readOnly: readonly }) as unknown as SqliteDatabase;
}
