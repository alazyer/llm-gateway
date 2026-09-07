/**
 * Async transaction helper (multi-dialect).
 *
 * Replaces the synchronous `runInTransaction` in `src/db/ai-chat-repository.ts`,
 * which used raw `db.exec("BEGIN TRANSACTION")` / `"COMMIT"` and documented
 * that SQLite has no nested transactions.
 *
 * Drizzle's `db.transaction(work)` is dialect-aware (SQLite and PostgreSQL
 * both use `BEGIN`/`COMMIT` under the hood) and handles savepoints, so the
 * "no nested transactions" caveat is retired. The callback receives a
 * transaction-scoped Drizzle database handle and returns a `Promise<T>`.
 */

import { getDatabase, type DrizzleDb } from "./client.js";

/**
 * Minimal structural type for "something with a `.transaction` that accepts an
 * async callback returning `T`". The union `DrizzleDb` exposes two conflicting
 * `.transaction` overloads (SQLite's is synchronous, PostgreSQL's is async),
 * which TypeScript cannot reconcile even though both accept a Promise-returning
 * callback at runtime. This structural view lets us call through the union.
 */
type Transactional<T> = {
  transaction(work: (tx: DrizzleDb) => Promise<T>): T;
};

/**
 * Run `work` inside a single database transaction so a failure rolls back all
 * of it. Use this when two or more mutations must be atomic (e.g. archive +
 * rename in one PATCH, or clear-messages + touch-session).
 *
 * @param work A transaction-scoped async callback receiving a Drizzle `tx`.
 * @returns The value returned by `work`.
 */
export async function runInTransaction<T>(
  work: (tx: DrizzleDb) => Promise<T>,
): Promise<T> {
  const db = getDatabase();
  // Drizzle's SQLite adapter awaits async callbacks; PostgreSQL is natively
  // async. The dialect check is only to satisfy the union's overloaded type —
  // at runtime both branches await `work`.
  const txDb = db as unknown as Transactional<T>;
  return txDb.transaction(work);
}
