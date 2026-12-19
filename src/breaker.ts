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

export class RowGuardTripError extends Error {
  override readonly name = "RowGuardTripError";
  readonly scope: RowGuardScope;
  readonly rowsRead: number;
  readonly limit: number;
  readonly sql?: string;
  readonly requestRowsRead: number;

  constructor(info: RowGuardTripInfo) {
    super(
      `rowguard tripped (${info.scope}): rows_read=${info.rowsRead} limit=${info.limit}` +
        (info.sql ? ` sql=${truncate(info.sql, 120)}` : ""),
    );
    this.scope = info.scope;
    this.rowsRead = info.rowsRead;
    this.limit = info.limit;
    this.requestRowsRead = info.requestRowsRead;
    if (info.sql !== undefined) this.sql = info.sql;
  }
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
  raw(options?: { columnNames?: boolean }): Promise<unknown>;
}

export interface D1Like {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<(D1ResultLike & { results?: T[] })[]>;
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

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

function assertMax(n: number | undefined, name: string): void {
  if (n === undefined) return;
  if (!Number.isFinite(n) || n < 0) {
    throw new RangeError(`${name} must be a finite number >= 0`);
  }
}

/** Bind host methods to the real target (avoids workerd Illegal invocation). */
function proxyHost<T extends object>(t: T, o: Record<PropertyKey, unknown>): T {
  return new Proxy(t, {
    get(target, prop) {
      if (prop in o) return o[prop];
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

const ORIG_STMT = /* @__PURE__ */ Symbol("rg");
const STMT_SQL = /* @__PURE__ */ Symbol("rg.sql");

type WrappedStmt = D1PreparedStatementLike & {
  [ORIG_STMT]?: D1PreparedStatementLike;
  [STMT_SQL]?: string;
};

export function createRowGuard(options: RowGuardOptions = {}): RowGuard {
  assertMax(options.maxRowsPerQuery, "maxRowsPerQuery");
  assertMax(options.maxRowsPerRequest, "maxRowsPerRequest");
  const maxQuery = options.maxRowsPerQuery;
  const maxRequest = options.maxRowsPerRequest;
  const mode: RowGuardMode = options.mode ?? "throw";
  const onTrip = options.onTrip;
  let requestRows = 0;

  function trip(info: Omit<RowGuardTripInfo, "requestRowsRead">): void {
    const full: RowGuardTripInfo = { ...info, requestRowsRead: requestRows };
    try {
      onTrip?.(full);
    } catch {
      /* telemetry must never defeat throw mode */
    }
    if (mode === "warn") {
      console.warn(`[rowguard] ${full.scope} rows_read=${full.rowsRead} limit=${full.limit}`);
      return;
    }
    throw new RowGuardTripError(full);
  }

  function check(scope: RowGuardScope, rows: number, limit: number, sql?: string): void {
    const info: Omit<RowGuardTripInfo, "requestRowsRead"> = { scope, rowsRead: rows, limit };
    if (sql !== undefined) info.sql = sql;
    trip(info);
  }

  // Throw mode: once the request budget is spent, refuse further queries before
  // they run, so a caller that catches the trip cannot keep paying for reads.
  // A refusal throws without calling onTrip again (the original trip already did).
  function gate(sql?: string): void {
    if (mode === "throw" && maxRequest !== undefined && requestRows > maxRequest) {
      const info: RowGuardTripInfo = {
        scope: "request",
        rowsRead: requestRows,
        limit: maxRequest,
        requestRowsRead: requestRows,
      };
      if (sql !== undefined) info.sql = sql;
      throw new RowGuardTripError(info);
    }
  }

  function observe(rowsRead: number, sql?: string): void {
    const n = Number.isFinite(rowsRead) ? Math.max(0, rowsRead) : 0;
    requestRows += n;
    if (maxQuery !== undefined && n > maxQuery) check("query", n, maxQuery, sql);
    else if (maxRequest !== undefined && requestRows > maxRequest) {
      check("request", requestRows, maxRequest, sql);
    }
  }

  function wrapStatement(stmt: D1PreparedStatementLike, sql: string): D1PreparedStatementLike {
    const wrapped: WrappedStmt = {
      [ORIG_STMT]: stmt,
      [STMT_SQL]: sql,
      bind(...values: unknown[]) {
        return wrapStatement(stmt.bind(...values), sql);
      },
      async run() {
        gate(sql);
        const result = await stmt.run();
        observe(result.meta?.rows_read ?? 0, sql);
        return result;
      },
      async all() {
        gate(sql);
        const result = await stmt.all();
        observe(result.meta?.rows_read ?? 0, sql);
        return result;
      },
      async first(colName?: string) {
        gate(sql);
        const result = await stmt.run();
        observe(result.meta?.rows_read ?? 0, sql);
        const row = result.results?.[0] as Record<string, unknown> | undefined;
        if (row == null) return null;
        if (colName !== undefined) {
          if (!(colName in row)) {
            throw new Error(`D1_ERROR: No such column: ${colName}`);
          }
          return row[colName];
        }
        return row;
      },
      async raw(opts?: { columnNames?: boolean }) {
        gate(sql);
        const result = await stmt.all();
        observe(result.meta?.rows_read ?? 0, sql);
        const rows = (result.results ?? []) as Record<string, unknown>[];
        if (rows.length === 0) return [];
        const keys = Object.keys(rows[0]!);
        const values = rows.map((r) => keys.map((k) => r[k]));
        if (opts?.columnNames) return [keys, ...values];
        return values;
      },
    };
    return wrapped;
  }

  function unwrapStmt(stmt: D1PreparedStatementLike): D1PreparedStatementLike {
    return (stmt as WrappedStmt)[ORIG_STMT] ?? stmt;
  }

  function stmtSql(stmt?: D1PreparedStatementLike): string | undefined {
    return stmt ? (stmt as WrappedStmt)[STMT_SQL] : undefined;
  }

  function wrapCursor(cursor: SqlStorageCursorLike, sql: string): SqlStorageCursorLike {
    let seen = 0;
    let tripped = false;
    const sync = (suppressThrow = false): void => {
      const raw = cursor.rowsRead;
      const cur = Number.isFinite(raw) ? Math.max(0, raw) : seen;
      const delta = Math.max(0, cur - seen);
      seen = Math.max(seen, cur);
      requestRows += delta;
      if (tripped) return;
      let scope: RowGuardScope | undefined;
      let rows = 0;
      let limit = 0;
      if (maxQuery !== undefined && seen > maxQuery) {
        scope = "query";
        rows = seen;
        limit = maxQuery;
      } else if (maxRequest !== undefined && requestRows > maxRequest) {
        scope = "request";
        rows = requestRows;
        limit = maxRequest;
      }
      if (!scope) return;
      tripped = true;
      if (suppressThrow) {
        const info: RowGuardTripInfo = {
          scope,
          rowsRead: rows,
          limit,
          requestRowsRead: requestRows,
        };
        if (sql !== undefined) info.sql = sql;
        try {
          onTrip?.(info);
        } catch {
          /* ignore */
        }
        if (mode === "warn") {
          console.warn(`[rowguard] ${scope} rows_read=${rows} limit=${limit}`);
        }
        return;
      }
      check(scope, rows, limit, sql);
    };
    sync();

    const runSync = (fn: () => unknown): unknown => {
      let failed = false;
      try {
        return fn();
      } catch (e) {
        failed = true;
        throw e;
      } finally {
        sync(failed);
      }
    };

    const makeIter = <T>(it: Iterator<T>): IterableIterator<T> => ({
      next() {
        return runSync(() => it.next()) as IteratorResult<T>;
      },
      return(value?: unknown) {
        return runSync(() =>
          it.return ? it.return(value) : { done: true as const, value: undefined },
        ) as IteratorResult<T>;
      },
      throw(e?: unknown) {
        return runSync(() => {
          if (it.throw) return it.throw(e);
          throw e;
        }) as IteratorResult<T>;
      },
      [Symbol.iterator]() {
        return this;
      },
    });

    return {
      get rowsRead() {
        return cursor.rowsRead;
      },
      get rowsWritten() {
        return cursor.rowsWritten;
      },
      get columnNames() {
        return cursor.columnNames;
      },
      next() {
        return runSync(() => cursor.next()) as IteratorResult<Record<string, unknown>>;
      },
      toArray() {
        return runSync(() => cursor.toArray()) as Record<string, unknown>[];
      },
      one() {
        return runSync(() => cursor.one()) as Record<string, unknown>;
      },
      raw() {
        const it = cursor.raw();
        return (function* () {
          let failed = false;
          try {
            for (const row of it) {
              sync();
              yield row;
            }
          } catch (e) {
            failed = true;
            throw e;
          } finally {
            sync(failed);
          }
        })();
      },
      [Symbol.iterator]() {
        return makeIter(cursor[Symbol.iterator]());
      },
    };
  }

  function wrapD1Inner<T extends D1Like>(db: T): T {
    const overrides: Record<PropertyKey, unknown> = {
      prepare(query: string) {
        return wrapStatement(db.prepare(query), query);
      },
      async batch(statements: D1PreparedStatementLike[]) {
        gate(stmtSql(statements[0]));
        const results = await db.batch(statements.map(unwrapStmt));
        let pending: Omit<RowGuardTripInfo, "requestRowsRead"> | undefined;
        // Statement that pushed the request over its limit, for the trip's sql.
        let over = -1;
        for (let i = 0; i < results.length; i++) {
          const raw = results[i]?.meta?.rows_read;
          const n = Number.isFinite(raw) ? Math.max(0, raw as number) : 0;
          requestRows += n;
          if (over < 0 && maxRequest !== undefined && requestRows > maxRequest) over = i;
          const sql = stmtSql(statements[i]);
          if (maxQuery !== undefined && n > maxQuery && !pending) {
            pending = { scope: "query", rowsRead: n, limit: maxQuery };
            if (sql !== undefined) pending.sql = sql;
          }
        }
        if (!pending && maxRequest !== undefined && requestRows > maxRequest) {
          pending = { scope: "request", rowsRead: requestRows, limit: maxRequest };
          const sql = stmtSql(statements[over]);
          if (sql !== undefined) pending.sql = sql;
        }
        if (pending) trip(pending);
        return results;
      },
    };
    if (typeof db.withSession === "function") {
      overrides.withSession = (...args: unknown[]) => wrapD1Inner(db.withSession!(...args));
    }
    // exec() reports no meta.rows_read, so it is gated (refused once the request
    // budget is spent) but never counted.
    if (typeof db.exec === "function") {
      overrides.exec = async (query: string) => {
        gate(query);
        return db.exec!(query);
      };
    }
    return proxyHost(db, overrides) as T;
  }

  return {
    wrapD1: wrapD1Inner,

    wrapSqlStorage<T extends SqlStorageLike>(sql: T): T {
      return proxyHost(sql, {
        exec(query: string, ...bindings: unknown[]) {
          gate(query);
          return wrapCursor(sql.exec(query, ...bindings), query);
        },
      }) as T;
    },

    resetRequest() {
      requestRows = 0;
    },

    getRequestRowsRead() {
      return requestRows;
    },
  };
}
