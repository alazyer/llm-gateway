/**
 * Drizzle-backed database connection client (multi-dialect).
 *
 * Replaces the synchronous `node:sqlite` singleton in `src/db/index.ts` with a
 * Drizzle ORM connection that supports both SQLite (`better-sqlite3`) and
 * PostgreSQL (`node-postgres`), selected by `DB_DIALECT`.
 *
 * Contract:
 * - {@link openDatabase} opens (or returns the existing) connection for the
 *   selected dialect and caches it as a singleton.
 * - {@link getDatabase} returns the cached connection, throwing if not opened.
 * - {@link closeDatabase} closes the connection; it is `async` because
 *   PostgreSQL requires `pool.end()` to be awaited.
 *
 * SQLite: a file-based `better-sqlite3` connection at the path from
 * `GATEWAY_DB_PATH` (default `./data/gateway.db`), with write-ahead logging and
 * foreign-key enforcement enabled. The singleton is keyed by the resolved path
 * so test isolation with distinct `GATEWAY_DB_PATH` values is preserved (a
 * different path closes the old connection and opens a new one).
 *
 * PostgreSQL: a `pg.Pool` opened from the `DATABASE_URL` connection string,
 * cached as a singleton.
 */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema/index.js";
import { getDialect } from "./dialect.js";
import {
  type RawSqlClient,
  createSqliteRawClient,
  createPgRawClient,
} from "./raw-client.js";

/** Union Drizzle database type covering both supported dialects. */
export type DrizzleDb = BetterSQLite3Database<typeof schema> | NodePgDatabase<typeof schema>;

/** Default SQLite database path when GATEWAY_DB_PATH is not set. */
const DEFAULT_DB_PATH = "./data/gateway.db";

let dbInstance: DrizzleDb | null = null;
let dbPath: string | null = null;
let pgPool: Pool | null = null;
let rawClientInstance: RawSqlClient | null = null;

/**
 * Open (or return the existing) database connection for the selected dialect.
 *
 * @see src/db/index.ts for the original synchronous SQLite singleton this
 * replaces. The names and semantics are preserved so callers migrate
 * incrementally; only the return type changes (DatabaseSync → DrizzleDb).
 */
export function openDatabase(env: NodeJS.ProcessEnv = process.env): DrizzleDb {
  const dialect = getDialect(env);

  if (dialect === "sqlite") {
    return openSqlite(env);
  }
  return openPostgres(env);
}

function openSqlite(env: NodeJS.ProcessEnv): DrizzleDb {
  const requestedPath = resolve(env.GATEWAY_DB_PATH ?? DEFAULT_DB_PATH);

  // If we have an existing instance at the same path, return it.
  if (dbInstance && dbPath === requestedPath) {
    return dbInstance;
  }

  // If the path changed, close the existing connection.
  if (dbInstance) {
    closeSqlite();
  }

  // Ensure the parent directory exists.
  mkdirSync(dirname(requestedPath), { recursive: true });

  const sqlite = new Database(requestedPath);

  // Enable WAL mode for better concurrency (single-writer, multi-reader).
  sqlite.pragma("journal_mode = WAL");
  // Enforce foreign keys (off by default in SQLite).
  sqlite.pragma("foreign_keys = ON");

  dbInstance = drizzle(sqlite, { schema });
  rawClientInstance = createSqliteRawClient(dbInstance);
  dbPath = requestedPath;
  return dbInstance;
}

function openPostgres(env: NodeJS.ProcessEnv): DrizzleDb {
  // `DATABASE_URL` is deployment-level; fall back to the process environment so
  // tests passing a partial env (with only `DB_DIALECT=postgres` at the process
  // level) still resolve the connection string without repeating it per call.
  const connectionString = env.DATABASE_URL ?? process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required when DB_DIALECT=postgres.");
  }

  // Singleton: a pool is expensive to open; reuse it once created.
  if (dbInstance) {
    return dbInstance;
  }

  pgPool = new Pool({ connectionString });
  dbInstance = drizzlePg(pgPool, { schema });
  rawClientInstance = createPgRawClient(dbInstance);
  return dbInstance;
}

/**
 * Close the singleton database connection, if one is open. Safe to call
 * multiple times; subsequent calls are no-ops.
 *
 * `async` because the PostgreSQL pool is closed via `pool.end()` (which returns
 * a Promise). SQLite's `better-sqlite3` close is synchronous.
 */
export async function closeDatabase(): Promise<void> {
  if (pgPool) {
    await pgPool.end();
    pgPool = null;
  }
  closeSqlite();
  dbInstance = null;
  rawClientInstance = null;
  dbPath = null;
}

/** Close the SQLite connection (if any) synchronously. */
function closeSqlite(): void {
  if (dbInstance && dbPath !== null) {
    // The Drizzle wrapper does not expose close() on its public type surface;
    // reach the underlying better-sqlite3 Database via the $client accessor
    // (present at runtime) for the singleton lifecycle (shutdown / path switch).
    const underlying = (dbInstance as unknown as { $client?: { close?: () => void } }).$client;
    if (underlying && typeof underlying.close === "function") {
      underlying.close();
    }
  }
  dbPath = null;
}

/**
 * Return the current singleton connection, or throw if the database has not
 * been opened yet. Useful for code paths that expect the database to already
 * be initialized.
 */
export function getDatabase(): DrizzleDb {
  if (!dbInstance) {
    throw new Error("Database has not been opened. Call openDatabase() first.");
  }
  return dbInstance;
}

/**
 * Return the current singleton raw-SQL client, or throw if the database has not
 * been opened yet. Mirrors `getDatabase()` — the client is constructed alongside
 * the Drizzle connection at the `openDatabase()`` .
 */
export function getRawSqlClient(): RawSqlClient {
  if (!rawClientInstance) {
    throw new Error("Database has not been opened. Call openDatabase() first.");
  }
  return rawClientInstance;
}
