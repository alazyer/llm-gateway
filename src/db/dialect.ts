/**
 * Persistence dialect selection.
 *
 * The gateway supports two SQL dialects, selected at startup via the
 * `DB_DIALECT` environment variable:
 *
 * - `sqlite` (default) — file-based, single-process, zero-config.
 * - `postgres` — external managed database via a connection pool.
 *
 * One async data-access code path (the Drizzle repository layer) serves both
 * dialects. There is no synchronous PostgreSQL driver, so every repository
 * function is `async` regardless of dialect.
 */

/** Supported SQL dialects. */
export type Dialect = "sqlite" | "postgres";

/**
 * Resolve the persistence dialect from the environment.
 *
 * Reads `DB_DIALECT` (default `"sqlite"`), falling back to `process.env.DB_DIALECT`
 * when the passed `env` does not set it. This lets tests pass a partial env
 * (e.g. `{ GATEWAY_DB_PATH: ... }`) while the deployment-level `DB_DIALECT`
 * still flows through from the process environment — so a `unit-pg` test project
 * that sets `DB_DIALECT=postgres` at the process level drives every test onto
 * PostgreSQL without each test having to repeat the dialect.
 *
 * Throws on any unsupported value so startup fails loudly before a database
 * connection is opened.
 */
export function getDialect(env: NodeJS.ProcessEnv = process.env): Dialect {
  const value = env.DB_DIALECT ?? process.env.DB_DIALECT ?? "sqlite";
  if (value !== "sqlite" && value !== "postgres") {
    throw new Error(
      `Unsupported DB_DIALECT: ${value}. Supported values: "sqlite", "postgres".`,
    );
  }
  return value;
}
