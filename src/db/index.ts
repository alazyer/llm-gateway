/**
 * Canonical database entry point.
 *
 * Re-exports the Drizzle-backed multi-dialect client (`src/db/client.ts`) so
 * existing imports of `openDatabase` / `getDatabase` / `closeDatabase` from
 * `src/db/index.js` resolve to the Drizzle connection. This is the single
 * connection used by all repositories and the migration runner.
 *
 * Note: `closeDatabase` is `async` (the PostgreSQL pool closes via an awaited
 * `pool.end()`); callers MUST `await closeDatabase()`.
 */

export { type DrizzleDb } from "./client.js";
export { openDatabase, getDatabase, closeDatabase, getRawSqlClient } from "./client.js";
export { type RawSqlClient } from "./raw-client.js";
export { type ModelRow, type ModelChainRow, type ChainModelRow, type GatewayConfigRow, type SchemaMigrationRow } from "./types.js";
