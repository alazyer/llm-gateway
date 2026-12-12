/**
 * Drizzle Kit configuration.
 *
 * Used only as a dev aid (e.g. `drizzle-kit generate` to diff schema changes
 * into migration SQL). The gateway does NOT use `drizzle-kit` as its runtime
 * migration runner — the existing versioned runner in `src/db/migrations/` is
 * retained and made dialect-aware.
 *
 * `drizzle-kit` introspects against a specific dialect, so pick the dialect
 * via `DB_DIALECT` (default `sqlite`).
 */

import { defineConfig } from "drizzle-kit";
import { getDialect } from "./src/db/dialect.js";

const dialect = getDialect();

export default defineConfig({
  schema: "./src/db/schema/index.ts",
  out: "./drizzle",
  dialect,
  // SQLite only: the file to introspect for `drizzle-kit studio` / push.
  ...(dialect === "sqlite"
    ? { dbCredentials: { url: process.env.GATEWAY_DB_PATH ?? "./data/gateway.db" } }
    : { dbCredentials: { url: process.env.DATABASE_URL ?? "" } }),
});
