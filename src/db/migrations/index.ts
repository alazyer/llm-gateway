import { sql } from "drizzle-orm";

import type { DrizzleDb } from "../client.js";
import { getDialect } from "../dialect.js";

/**
 * A migration is a numbered function that receives the Drizzle database
 * connection and executes DDL/DML to evolve the schema. `up` is async because
 * the connection may be SQLite (sync driver wrapped async) or PostgreSQL
 * (natively async).
 */
export interface Migration {
  version: number;
  name: string;
  up: (db: DrizzleDb) => Promise<void>;
}

/**
 * Structural view of the raw-SQL methods the runner needs. The union
 * `DrizzleDb` exposes SQLite-only (`run`/`all`) and Postgres-only (`execute`)
 * members; TypeScript cannot reconcile them on a union. All of these methods
 * exist and work on both dialects at runtime; this structural cast lets us call
 * through the union.
 *
 * Transactions are driven by manual `BEGIN`/`COMMIT`/`ROLLBACK` SQL rather than
 * `db.transaction(work)` — see `src/db/transactions.ts` for why (better-sqlite3
 * rejects promise-returning transaction callbacks).
 */
interface RawSqlDb {
  all(query: ReturnType<typeof sql>): Promise<unknown[]>;
  run(query: ReturnType<typeof sql>): Promise<unknown>;
  execute(query: ReturnType<typeof sql>): Promise<{ rows: unknown[] }>;
}

/** Cast a `DrizzleDb` union member to the raw-SQL structural view. */
function asRaw(db: DrizzleDb): RawSqlDb {
  return db as unknown as RawSqlDb;
}

/**
 * Return the current schema version recorded in `schema_migrations`, or 0 if
 * the table does not exist yet (fresh database). Dialect-aware: detects the
 * table via SQLite `sqlite_master` or PostgreSQL `information_schema.tables`.
 */
export async function getCurrentVersion(db: DrizzleDb): Promise<number> {
  const dialect = getDialect();
  const raw = asRaw(db);

  if (dialect === "postgres") {
    const tableCheck = await raw.execute(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'schema_migrations'`,
    );
    if (!Array.isArray(tableCheck.rows) || tableCheck.rows.length === 0) {
      return 0;
    }
  } else {
    const tableCheck = (await raw.all(
      sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
    )) as Array<{ name: string }>;
    if (tableCheck.length === 0) {
      return 0;
    }
  }

  const versionRows = (await raw.all(
    sql`SELECT MAX(version) AS version FROM schema_migrations`,
  )) as Array<{ version: number | null }>;

  return versionRows[0]?.version ?? 0;
}

/**
 * Apply all pending migrations sequentially.
 *
 * Each migration is wrapped in its own transaction. If any migration fails,
 * the process throws and the database is left at the last successful version.
 */
export async function runMigrations(
  db: DrizzleDb,
  migrations: Migration[],
): Promise<void> {
  const currentVersion = await getCurrentVersion(db);
  const pending = migrations
    .filter((m) => m.version > currentVersion)
    .sort((a, b) => a.version - b.version);

  if (pending.length === 0) {
    return;
  }

  const raw = asRaw(db);

  for (const migration of pending) {
    console.log(
      `[db] Applying migration ${String(migration.version).padStart(3, "0")}: ${migration.name}`,
    );

    // Manual transaction control (BEGIN/COMMIT/ROLLBACK) instead of
    // `db.transaction(work)`: better-sqlite3's transaction wrapper rejects
    // promise-returning callbacks, and the union's `.transaction` overloads
    // conflict across dialects. See `src/db/transactions.ts` for the rationale.
    await raw.run(sql`BEGIN`);
    try {
      await migration.up(db);
      await raw.run(sql`INSERT INTO schema_migrations (version) VALUES (${migration.version})`);
      await raw.run(sql`COMMIT`);
    } catch (error) {
      try {
        await raw.run(sql`ROLLBACK`);
      } catch {
        // Swallow rollback errors — the original error is what callers need.
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Migration ${String(migration.version).padStart(3, "0")} (${migration.name}) failed: ${message}`,
      );
    }

    console.log(
      `[db] Migration ${String(migration.version).padStart(3, "0")} applied successfully`,
    );
  }
}
