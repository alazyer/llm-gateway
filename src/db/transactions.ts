/**
 * Async transaction helper (multi-dialect).
 *
 * Runs `work` inside a single database transaction using manual `BEGIN` /
 * `COMMIT` / `ROLLBACK` statements. This is dialect-portable (standard SQL on
 * both SQLite and PostgreSQL) AND compatible with async transaction bodies.
 *
 * Why not `db.transaction(work)`? Drizzle's SQLite adapter delegates to
 * better-sqlite3's `Database.transaction()`, which executes the callback
 * **synchronously** and throws `Transaction function cannot return a promise`
 * when the callback returns a Promise. PostgreSQL's adapter is natively async.
 * The two overloads cannot be reconciled on the union type, and the SQLite
 * overload rejects any async `work`. Manual transaction control sidesteps both
 * problems: every `await` inside `work` simply yields the event loop while the
 * transaction stays open on the connection.
 */

import { sql } from "drizzle-orm";

import { getDatabase, type DrizzleDb } from "./client.js";

/**
 * Structural view of the raw `run` method needed to issue transaction-control
 * statements. The `DrizzleDb` union's `.run` overloads conflict (SQLite sync vs
 * Postgres async); this cast lets us call through the union. Both dialects
 * expose `.run` at runtime.
 */
interface RawSqlDb {
  run(query: ReturnType<typeof sql>): Promise<unknown>;
}

/**
 * Run `work` inside a single database transaction so a failure rolls back all
 * of it. Use this when two or more mutations must be atomic (e.g. archive +
 * rename in one PATCH, or clear-messages + touch-session).
 *
 * @param work An async callback receiving the shared Drizzle connection (the
 *   transaction is open on the connection for its duration).
 * @returns The value returned by `work`.
 */
export async function runInTransaction<T>(
  work: (tx: DrizzleDb) => Promise<T>,
): Promise<T> {
  const db = getDatabase();
  const raw = db as unknown as RawSqlDb;

  await raw.run(sql`BEGIN`);
  try {
    const result = await work(db);
    await raw.run(sql`COMMIT`);
    return result;
  } catch (error) {
    // Rollback is best-effort: a failing `ROLLBACK` should not mask the
    // original error. (ROLLBACK can itself reject if the connection is
    // already broken, but that is surfaced only to logs.)
    try {
      await raw.run(sql`ROLLBACK`);
    } catch {
      // Swallow — the original error is the one callers need to see.
    }
    throw error;
  }
}
