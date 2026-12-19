/**
 * rowguard — library entry (CLI / X-ray / index synth).
 * Runtime breaker: import from `rowguard/breaker` (separate <2 KB entry).
 */

export {
  createRowGuard,
  RowGuardTripError,
  type D1Like,
  type D1PreparedStatementLike,
  type D1ResultLike,
  type RowGuard,
  type RowGuardMode,
  type RowGuardOptions,
  type RowGuardScope,
  type RowGuardTripInfo,
  type SqlStorageCursorLike,
  type SqlStorageLike,
} from "./breaker.ts";

export {
  estUsd,
  projectRowsAtScale,
  USD_PER_MILLION_ROWS_READ,
  WORKERS_PAID_INCLUDED_ROWS_READ_PER_MONTH,
  type EstUsdOptions,
} from "./pricing.ts";

export {
  assertSelectOnly,
  extractCteNames,
  extractOrderByColumnRefs,
  extractOrderByColumns,
  extractTableAliases,
  extractWhereColumnRefs,
  extractWhereColumns,
  hasLeadingWildcardLike,
  hasOrWhere,
  hasSelectStarNoLimit,
  measureRowsRead,
  outerQuerySql,
  parseExplainQueryPlan,
  quoteIdent,
  stripSqlCommentsAndStrings,
  unwrapIdent,
  xrayQuery,
  type ColumnRef,
  type PlanKind,
  type PlanStep,
  type XrayFinding,
  type XrayResult,
} from "./xray.ts";

export {
  assertIndexDdl,
  buildIndexName,
  extractPrimaryTable,
  synthesizeIndexes,
  tableColumnNames,
  verifyIndex,
  type IndexCandidate,
  type VerifyIndexOptions,
  type VerifyReport,
} from "./index-synth.ts";

export {
  buildD1UsageRequests,
  CLOUDFLARE_GRAPHQL_ENDPOINT,
  evaluateD1Usage,
  fetchD1Usage,
  formatWatchAlert,
  parseD1DatabaseStats,
  parseD1QueryStats,
  parseWebhookUrl,
  parseWindow,
  sendWatchAlert,
  type D1DatabaseStat,
  type D1QueryStat,
  type D1Usage,
  type D1UsageRequest,
  type WatchFinding,
  type WatchFindingKind,
  type WatchThresholds,
  queriesWindowStart,
  QUERIES_MAX_WINDOW_MS,
} from "./watch.ts";

export { formatWatchXray, placeholderCount, watchParams, xrayWatchFindings, type WatchXray } from "./watch-xray.ts";

export { openSqlite, type SqliteDatabase, type SqliteStatement } from "./sqlite.ts";

export { flaregateHook } from "./flaregate-hook.ts";
