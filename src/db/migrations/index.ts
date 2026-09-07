import type { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";

import type { SchemaMigrationRow } from "../types.js";
import type { DrizzleDb } from "../client.js";
import { getDialect } from "../dialect.js";

/**
 * A migration is a numbered function that receives the database connection
 * and executes DDL/DML to evolve the schema.
 */
export interface Migration {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
}

/**
 * Return the current schema version recorded in `schema_migrations`,
 * or 0 if the table does not exist yet (fresh database).
 */
export function getCurrentVersion(db: DatabaseSync): number {
  // Check whether the schema_migrations table exists.
  const tableCheck = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get();

  if (!tableCheck) {
    return 0;
  }

  const row = db
    .prepare("SELECT MAX(version) AS version FROM schema_migrations")
    .get() as SchemaMigrationRow | undefined;

  return row?.version ?? 0;
}

/**
 * Apply all pending migrations sequentially.
 *
 * Each migration is wrapped in its own transaction. If any migration fails,
 * the process throws and the database is left at the last successful version.
 */
export function runMigrations(db: DatabaseSync, migrations: Migration[]): void {
  const currentVersion = getCurrentVersion(db);
  const pending = migrations
    .filter((m) => m.version > currentVersion)
    .sort((a, b) => a.version - b.version);

  if (pending.length === 0) {
    return;
  }

  for (const migration of pending) {
    console.log(
      `[db] Applying migration ${String(migration.version).padStart(3, "0")}: ${migration.name}`,
    );

    db.exec("BEGIN TRANSACTION");
    try {
      migration.up(db);
      db.prepare("INSERT INTO schema_migrations (version) VALUES (?)").run(
        migration.version,
      );
      db.exec("COMMIT");
      console.log(
        `[db] Migration ${String(migration.version).padStart(3, "0")} applied successfully`,
      );
    } catch (error) {
      db.exec("ROLLBACK");
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Migration ${String(migration.version).padStart(3, "0")} (${migration.name}) failed: ${message}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Async, multi-dialect migration runner (additive — not yet wired into boot)
// ---------------------------------------------------------------------------
//
// This parallel runner targets the Drizzle `DrizzleDb` union and supports both
// SQLite and PostgreSQL. It is intentionally separate from the synchronous
// `Migration` / `runMigrations` above so the existing boot path and the ~21
// test files that call `runMigrations` synchronously keep working unchanged.
//
// Phase 8 collapses this back into the canonical `Migration` / `runMigrations`
// exports (rewriting migrations 001–012 to the async `up` and switching every
// caller to `await`). Until then this is standalone un-wired code.

/**
 * Async migration over a Drizzle connection (SQLite or PostgreSQL).
 */
export interface MigrationAsync {
  version: number;
  name: string;
  up: (db: DrizzleDb) => Promise<void>;
}

/**
 * Structural view of the raw-SQL methods the async runner needs. The union
 * `DrizzleDb` exposes SQLite-only (`run`/`all`) and Postgres-only (`execute`)
 * members, plus conflicting sync/async `.transaction` overloads, which
 * TypeScript cannot reconcile on a union. All of these methods exist and work
 * on both dialects at runtime; this structural cast lets us call through the
 * union.
 */
interface RawSqlDb {
  all(query: ReturnType<typeof sql>): Promise<unknown[]>;
  run(query: ReturnType<typeof sql>): Promise<unknown>;
  execute(query: ReturnType<typeof sql>): Promise<{ rows: unknown[] }>;
  transaction(work: (tx: RawSqlDb) => Promise<unknown>): Promise<unknown>;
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
export async function getCurrentVersionAsync(db: DrizzleDb): Promise<number> {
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
 * Apply all pending async migrations sequentially.
 *
 * Each migration is wrapped in its own transaction. If any migration fails,
 * the process throws and the database is left at the last successful version.
 */
export async function runMigrationsAsync(
  db: DrizzleDb,
  migrations: MigrationAsync[],
): Promise<void> {
  const currentVersion = await getCurrentVersionAsync(db);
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

    await raw.transaction(async (tx) => {
      await migration.up(tx as unknown as DrizzleDb);
      await tx.run(sql`INSERT INTO schema_migrations (version) VALUES (${migration.version})`);
    });

    console.log(
      `[db] Migration ${String(migration.version).padStart(3, "0")} applied successfully`,
    );
  }
}
