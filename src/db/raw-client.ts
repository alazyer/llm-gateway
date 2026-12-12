/**
 * Typed raw-SQL client wrapper (multi-dialect).
 *
 * Provides a single type-safe interface over the raw-SQL surface of both
 * supported Drizzle dialects. The `DrizzleDb` union exposes dialect-specific
 * methods (`run`/`all`/`get` on SQLite, `execute` on PostgreSQL) with
 * incompatible signatures; this wrapper narrows at construction time so
 * callers never need `as unknown as` casts.
 *
 * Contract:
 * - {@link RawSqlClient} — the uniform interface (all methods Promise-returning).
 * - {@link createSqliteRawClient} — wraps a `BetterSQLite3Database`, resolving
 *   sync results in `Promise.resolve()` and aliasing `execute` to `run`.
 * - {@link createPgRawClient} — wraps a `NodePgDatabase`, delegating to async
 *   `execute()` and mapping `all`/`get` from `rows`.
 */

import { sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import type * as schema from "./schema/index.js";

/** Query type accepted by both Drizzle dialects' raw-SQL methods. */
type SqlQuery = ReturnType<typeof sql>;

/**
 * Uniform async raw-SQL interface covering both SQLite and PostgreSQL.
 *
 * Replaces the per-file `RawSqlDb` structural interfaces that were redeclared
 * in 6+ source files and 13 migration files. All methods are Promise-returning
 * so the interface is identical regardless of dialect.
 */
export interface RawSqlClient {
  run(query: SqlQuery): Promise<unknown>;
  all<T = unknown>(query: SqlQuery): Promise<T[]>;
  get<T = unknown>(query: SqlQuery): Promise<T | undefined>;
  execute<T = unknown>(query: SqlQuery): Promise<{ rows: T[] }>;
}

/**
 * Create a `RawSqlClient` wrapping a SQLite (`better-sqlite3`) Drizzle
 * connection.
 *
 * `better-sqlite3` is synchronous, so each method wraps its result in
 * `Promise.resolve()` to match the async interface. `execute` is aliased to
 * `run` (both exist at runtime on SQLite) and returns `{ rows: [] }` since
 * SQLite DDL/DML statements do not return rows.
 */
export function createSqliteRawClient(
  db: BetterSQLite3Database<typeof schema>,
): RawSqlClient {
  return {
    run(query: SqlQuery): Promise<unknown> {
      return Promise.resolve(db.run(query));
    },
    all<T = unknown>(query: SqlQuery): Promise<T[]> {
      return Promise.resolve(db.all<T>(query));
    },
    get<T = unknown>(query: SqlQuery): Promise<T | undefined> {
      return Promise.resolve(db.get<T>(query));
    },
    async execute<T = unknown>(_query: SqlQuery): Promise<{ rows: T[] }> {
      await Promise.resolve(db.run(_query));
      return { rows: [] };
    },
  };
}

/**
 * Create a `RawSqlClient` wrapping a PostgreSQL (`node-postgres`) Drizzle
 * connection.
 *
 * PostgreSQL is natively async. `execute` delegates to `db.execute()`. `run`
 * delegates to `execute` (discarding rows). `all` calls `execute` and
 * returns `.rows`. `get` calls `execute` and returns the first row (or
 * `undefined`).
 */
export function createPgRawClient(
  db: NodePgDatabase<typeof schema>,
): RawSqlClient {
  return {
    async run(query: SqlQuery): Promise<unknown> {
      return db.execute(query);
    },
    async all<T = unknown>(query: SqlQuery): Promise<T[]> {
      const result = await db.execute(query);
      return result.rows as T[];
    },
    async get<T = unknown>(query: SqlQuery): Promise<T | undefined> {
      const result = await db.execute(query);
      return (result.rows[0] ?? undefined) as T | undefined;
    },
    async execute<T = unknown>(query: SqlQuery): Promise<{ rows: T[] }> {
      const result = await db.execute(query);
      return { rows: result.rows as T[] };
    },
  };
}
