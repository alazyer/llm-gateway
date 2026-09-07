## Why

The gateway's persistence layer is locked to SQLite via Node's built-in `node:sqlite` (`DatabaseSync`) — hand-written raw SQL, synchronous repositories, no ORM, no abstraction interface. SQLite remains the right default for single-process deployments, but the hard coupling to a single synchronous driver (a) prevents operators from running a managed external database for HA/concurrency, and (b) bakes SQLite-specific behavior (`PRAGMA`, `sqlite_master`, `AUTOINCREMENT`, booleans-as-INTEGER, `LIMIT -1`) directly into repository code with no seam. Adopting Drizzle ORM introduces a dialect abstraction with working support for both SQLite and PostgreSQL, while keeping the existing versioned migration runner and schema.

## What Changes

- Adopt **Drizzle ORM** as the data-access layer (`drizzle-orm` + `better-sqlite3` for SQLite, `drizzle-orm/node-postgres` + `pg` for PostgreSQL).
- Define the schema declaratively in TypeScript (`src/db/schema/`): one table set per dialect. Table definitions become the source of truth for row types (`$inferSelect`/`$inferInsert`), replacing the hand-written interfaces in `src/db/types.ts`.
- Add a dialect selector: `DB_DIALECT` env var (`sqlite` default, `postgres` opt-in). PostgreSQL requires `DATABASE_URL`.
- **BREAKING (internal)**: all repository functions become `async` returning `Promise`. There is no synchronous Postgres driver, so a single async code path serves both dialects.
- New `src/db/client.ts` replaces `src/db/index.ts` as the connection singleton (`openDatabase`/`getDatabase`/`closeDatabase`); `closeDatabase` becomes async for `pool.end()`.
- Booleans map to native `boolean()` (Postgres) / `integer({ mode: "boolean" })` (SQLite) — `boolToInt`/`fromSqlBool` removed. JSON columns map to `jsonb()` / `text({ mode: "json" })` — manual `JSON.stringify`/`JSON.parse` removed.
- Column access moves from DB `snake_case` to TS `camelCase` (Drizzle maps `text("upstream_model")` ↔ `row.upstreamModel`).
- Migration runner becomes async and dialect-aware (`sqlite_master` ↔ `information_schema` for version detection). Existing migrations 001–012 are frozen (existing SQLite DBs already at v12 stay). New migration 013 is a Postgres baseline (no-op on SQLite).
- The `WorkspaceStorage` interface (17 methods) becomes async; `DbWorkspaceStorage` is reimplemented with Drizzle. `InMemoryWorkspaceStorage` becomes async to match.
- CI gains a `unit-pg` vitest project backed by a `postgres:16-alpine` service container; default `pnpm test` continues to run SQLite `unit` + `e2e`.

## Capabilities

### New Capabilities

- `database-dialect`: selection of a persistence dialect at startup (`DB_DIALECT`), the connection-management contract per dialect (SQLite file path vs Postgres `DATABASE_URL` pool), and the guarantee that one async data-access code path serves all supported dialects.

### Modified Capabilities

- `persistence`: REQ-PERSIST-001 changes from "SQLite as the persistence backend" to "SQLite or PostgreSQL, selected by `DB_DIALECT`, accessed via Drizzle ORM". REQ-PERSIST-002 becomes dialect-conditional (file path applies to SQLite; Postgres uses a connection string). Schema-column requirements (REQ-PERSIST-006…009) move from raw SQL types to ORM-mapped types with identical column names/constraints, and booleans/JSON are now expressed via ORM-native modes rather than INTEGER/TEXT.
- `migration`: version-detection becomes dialect-aware; `schema_migrations` table and sequential/idempotent semantics are unchanged. A Postgres baseline migration is added so a fresh Postgres database reaches schema parity with a v12 SQLite database.

## Impact

- **Dependencies**: add `drizzle-orm`, `better-sqlite3`, `pg`, `@types/pg`; dev `drizzle-kit`, `@types/better-sqlite3`. `Dockerfile` gains `python3 make g++` in the deps stage for the `better-sqlite3` native build.
- **Code**: `src/db/` (client, schema, transactions, migrations, repository, ai-chat-repository, ai-chat-audit-repository, seed, types), `src/workspace/` (storage + auth/context/rbac/usage), `src/routes/` (admin, ai-chat, admin-workspaces), `src/runtime-config.ts`, `src/copilot-proxy/registry.ts`, `src/server.ts`, `src/config.ts`.
- **APIs**: no external HTTP API changes. Internal repository signatures change (sync→async) — affects ~100 route-handler call sites (already `async`) and ~14 synchronous helper functions/closures that must become async.
- **Tests**: ~21 test files adopt the async DB setup pattern; boolean assertions move `0/1`→`true/false`; property access moves to camelCase. A Postgres test project (`unit-pg`) is added.
- **Operations**: new env vars `DB_DIALECT`, `DATABASE_URL`. Existing `GATEWAY_DB_PATH` and default SQLite behavior unchanged.
