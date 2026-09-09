## Context

Today the gateway persists all state through Node's built-in `node:sqlite` (`DatabaseSync`): hand-written raw SQL, synchronous repository free functions, a synchronous `runInTransaction` helper, and a singleton `openDatabase`/`getDatabase`/`closeDatabase` in `src/db/index.ts`. There is no `Database` abstraction interface — `DatabaseSync` and `SQLInputValue` are imported directly throughout. SQLite-specific behavior (`PRAGMA journal_mode=WAL`, `PRAGMA foreign_keys=ON`, `sqlite_master` catalog queries, `AUTOINCREMENT`, booleans stored as `INTEGER` 0/1 with `boolToInt`/`fromSqlBool`, `LIMIT -1`, the `.changes` property, `ON CONFLICT DO UPDATE`) is embedded in repository and storage code. JSON is stored as TEXT via manual `JSON.stringify`/`JSON.parse`; no JSON1 SQL functions are used. Migrations (001–012) are versioned, transactional, and tracked in `schema_migrations`; the runner is synchronous.

All Fastify route handlers across `admin.ts`, `ai-chat.ts`, and `admin-workspaces.ts` are already `async`; repository calls are made synchronously without `await`. A handful of synchronous helper functions/closures call repositories (`admin.ts` `refresh()`, `ai-chat.ts` `ensureOwnedSession()`/`writeAuditEvent()`, `runtime-config.ts`'s three functions, `copilot-proxy/registry.ts`'s `persistModelRegistration`/`persistDisconnect`, `workspace/auth.ts`+`context.ts` Fastify `preHandler` hooks). The `WorkspaceStorage` interface has 17 sync methods, with `InMemoryWorkspaceStorage` (default) and `DbWorkspaceStorage` (SQLite) selected at `app.ts:213`. `seedFromConfig` is synchronous and called only from tests today.

## Goals / Non-Goals

**Goals:**
- One `async` data-access code path served by Drizzle ORM, working against both SQLite and PostgreSQL.
- Keep existing SQLite databases working unchanged (migrations 001–012 frozen; SQLite on-disk representation of booleans-as-integer and JSON-as-text preserved).
- Keep the existing versioned migration runner (we do not adopt `drizzle-kit migrate` as the runner), made async and dialect-aware.
- A Postgres baseline migration that brings a fresh Postgres database to schema parity.
- Default `DB_DIALECT=sqlite` so existing deployments and the default `pnpm test` path change nothing operationally.

**Non-Goals:**
- No external HTTP API changes.
- No schema redesign; column names, constraints, and defaults are preserved (only TypeScript property access moves snake_case→camelCase).
- No read-replica / sharding / connection-pool-tuning abstractions.
- No migration of existing SQLite data to PostgreSQL; a Postgres deployment starts fresh and is provisioned via the admin/runtime APIs.

## Decisions

### D1. ORM: Drizzle (not Prisma, not Kysely)
- One codebase, two dialects via `drizzle-orm/sqlite-core` + `drizzle-orm/pg-core`. Prisma needs a separate schema per provider; Kysely has no schema DSL.
- Table definitions are the types (`$inferSelect`/`$inferInsert`), replacing hand-written `src/db/types.ts` interfaces. No codegen step (unlike `prisma generate`).
- API reads like SQL (`select().from(t).where(eq(...))`) — low cognitive distance from today's `db.prepare("...").get()`.
- Boolean/JSON column modes (`integer({mode:"boolean"})`, `text({mode:"json"})` ↔ `boolean()`, `jsonb()`) eliminate `boolToInt`/`fromSqlBool` and manual JSON (de)serialization.
- We keep our own migration runner; Drizzle does not own migrations the way Prisma does. `drizzle-kit` is used only as a dev aid for diffing, not as the runtime migrator.
- Alternatives rejected: Prisma (codegen, per-provider schema, owns migrations), Kysely (no schema DSL, no migration tooling, only a query builder).

### D2. SQLite driver: `better-sqlite3` (not `node:sqlite`)
- Drizzle's SQLite adapter targets `better-sqlite3`, not Node's built-in `DatabaseSync`. `better-sqlite3` is synchronous (queries resolve on the next microtask even when wrapped in a Promise), which keeps the phased async migration low-friction and tests fast.
- Cost: a native build step (`apk add python3 make g++` in the Dockerfile deps stage). `pg` is pure JS and needs no compilation.

### D3. All repositories become async, unconditionally
- There is no sync PostgreSQL driver, so once Postgres is supported, repos must be async. Maintaining a sync path for SQLite would double the test matrix and force dialect-conditional logic in route handlers.
- Mitigated friction: route handlers are already `async`; the real work is ~14 sync helper functions/closures that must become async, plus the 17-method `WorkspaceStorage` interface.

### D4. Migration strategy: keep our runner, freeze 001–012, add Postgres baseline 013
- Migrations 001–012 are frozen as the historical SQLite schema path. An existing SQLite DB at v12 stays at v12; its on-disk booleans-as-integer/JSON-as-text representation is preserved.
- Migration 013 (`postgres_baseline`) is a no-op on SQLite; on Postgres it `CREATE TABLE IF NOT EXISTS` the full schema with Postgres types. This lets one ordered registry apply identically across dialects.
- Future migrations (014+) can be hand-written or `drizzle-kit generate`-assisted; they are added to the same registry. We do not adopt `drizzle-kit migrate`, so `__drizzle_migrations` and `schema_migrations` do not coexist or conflict.
- DDL portability: `INTEGER PRIMARY KEY`, `CHECK (id=1)`, `ON DELETE CASCADE`, `CREATE UNIQUE INDEX`, `substr()` are portable. `AUTOINCREMENT` (migration 012, SQLite-only path) is frozen and never runs on Postgres — migration 013 uses `SERIAL` for `workspace_usage_records.id` instead.

### D5. Connection singleton, dialect-conditional
- New `src/db/client.ts` exposes `openDatabase`/`getDatabase`/`closeDatabase` with the same names as today (callers migrate incrementally). Return type changes from `DatabaseSync` to a `DrizzleDb` union (`BetterSQLite3Database | NodePgDatabase`).
- SQLite: singleton cached by resolved path (preserves test isolation with per-test `GATEWAY_DB_PATH`); sets `journal_mode=WAL` and `foreign_keys=ON` via `pragma()`.
- Postgres: `new Pool({ connectionString: DATABASE_URL })`; singleton. `closeDatabase()` becomes `Promise<void>` for `pool.end()`; SIGINT/SIGTERM handlers in `server.ts` `await` it.

### D6. Transactions: Drizzle `db.transaction`
- New `src/db/transactions.ts` `runInTransaction<T>(work) => Promise<T>` wraps `getDatabase().transaction(work)`. Drizzle handles savepoints, so the "no nested transactions" caveat in the old `ai-chat-repository.ts:10` helper is retired. The three current callers (two in `ai-chat.ts`, one in `DbWorkspaceStorage.createWorkspace`) switch to `await runInTransaction(async () => {...})`.

### D7. Portable query patterns (replaces SQLite-specific constructs)
- `LIMIT -1` (storage.ts:574) → omit `.limit()` when no bound is desired (Postgres rejects negative limits).
- `substr(timestamp,1,10)` (storage.ts:904) → `sql\`substr(timestamp, 1, 10)\`` (portable).
- `ON CONFLICT DO UPDATE` upserts → Drizzle `.onConflictDoUpdate({ target, set })` (both dialects).
- `.changes` row-count checks → `db.delete(...).returning({...})` then `rows.length > 0`.
- `nullIfUndefined` → `result[0] ?? null` (Drizzle returns `[]`, not `undefined`, for no rows).

### D8. Phasing: per-repository-module, leaves first
- Each phase is independently mergeable; `pnpm test:unit` (SQLite) stays green after each. Order: schema/client/migrations (additive) → `ai-chat-audit-repository` (1 fn) → `ai-chat-repository` → `repository.ts` (the big one) → `DbWorkspaceStorage` → boot switch → Postgres config/CI → cleanup. See tasks.md.
- **Additive-only for shared-signature code.** A repository function becoming async breaks every synchronous caller, so each module conversion is one atomic step (repo + callers + its tests together). The migration runner is the special case: its sync `Migration`/`runMigrations` signature is consumed by ~21 test `beforeEach` blocks and a test-constructed migration, so the signature change, the 001–012 body rewrites, and all caller updates MUST land in one atomic commit. To keep intermediate phases green, Phase 2 adds the new async runner as **standalone un-wired dead code** (a `MigrationAsync`/`runMigrationsAsync` parallel export + migration 013), leaving the existing sync runner and 001–012 untouched; Phase 4 performs the atomic swap (collapse the parallel async exports back into the canonical names, rewrite the 12 bodies to the Drizzle `sql` API, and update `server.ts` + all test setup + the migration test in one step).
- **Connection layer before repositories (reordering).** The original plan sequenced repository conversions (Phases 3–7) before the connection-layer swap (Phase 8). This is unworkable: Drizzle's SQLite adapter wraps `better-sqlite3`, not `node:sqlite`, so a Drizzle repository needs a `DrizzleDb` connection that does not exist until the connection layer (`src/db/client.ts`) is wired into boot + tests. Migrations must also run against that Drizzle connection (the async runner). Therefore the **connection + migration swap is the foundation** and is performed as Phase 4, *before* any repository conversion. After it, every repository conversion (audit → ai-chat → repository → workspace, Phases 5–8) is a clean incremental step against the Drizzle connection, and `src/db/index.ts` simply re-exports `src/db/client.ts` so existing imports keep resolving.

### D9. Raw-SQL pattern keeps hand-written row types + bridge mappers (task 7.2 / 10.1 deferred)

The Drizzle `DrizzleDb` union (`BetterSQLite3Database | NodePgDatabase`) exposes dialect-specific `.transaction()` overloads (SQLite sync vs Postgres async) and method sets (`.all/.run` vs `.execute`) that TypeScript cannot reconcile on the union. The Phase-4 foundation resolves this with a **`RawSqlDb` structural interface** (`all`/`get`/`run`/`execute` all returning `Promise`) and casts the union through it (`db as unknown as RawSqlDb`), so every repository/migration/storage query is written as `await raw.all(sql\`SELECT * FROM t WHERE ...\`)` — one async code path, both dialects.

A consequence of the raw-SQL pattern: `sql\`SELECT * FROM models\`` returns rows in the **raw DB column shape** (snake_case names, `0`/`1` integer booleans, JSON stored as TEXT) — *not* Drizzle's camelCase inferred types. Drizzle's `integer({ mode: "boolean" })` / `text({ mode: "json" })` modes only apply when reading through the **Drizzle query builder** (`db.select().from(models)`), which the raw-SQL pattern deliberately does not use (the builder reintroduces the union method-signature conflicts the structural cast avoids).

Therefore:

- **Task 7.2** (replace hand-written `src/db/types.ts` row interfaces with `typeof schema.X.$inferSelect`) is **deferred**. The hand-written `ModelRow`/`ModelChainRow`/`ChainModelRow`/`GatewayConfigRow` (snake_case, integer booleans, JSON-as-string) remain the canonical read/write shape for the raw-SQL repository, and for tests' `makeModel`/`makeChain` helpers. Replacing them with Drizzle inferred types requires switching the repository to the query builder — a separate change that would re-surface the union type pain and touch every repo function + every test helper again. That is out of scope for this change.
- The snake_case↔camelCase + `0/1`↔`true/false` boundary is bridged by **row mappers** at the consumption edges, mirroring the pre-existing `DbWorkspaceStorage.mapX` pattern: `runtime-config.ts` `mapGatewayConfigView` (gateway_config), `routes/admin.ts` `buildGatewayConfigInfo` (gateway_config) and the `ModelRead`/`ChainRead` view mappers (models/chains). These are the load-bearing bridges, not dead code.
- **Task 10.1** (remove `boolToInt`, `fromSqlBool`, `serialiseCorsOrigin`/`serialisePrefixes`/`serialiseModelFilter`, `nullIfUndefined`, `SQLInputValue`) is consequently **deferred** too — these helpers are *load-bearing* under the raw-SQL pattern: `boolToInt` writes native booleans to integer columns; `fromSqlBool` reads them back (in `mapGatewayConfigView` and the model mappers); `serialise*` JSON-encodes object/array config into TEXT columns; `nullIfUndefined` normalizes raw-SQL single-row reads. Removing them is only possible alongside the 7.2 query-builder switch. `SQLInputValue` was already removed during Phase 4 (the dynamic `SET` now uses `sql.join`). There are no `node:sqlite` *imports* left to remove (only comment/docstring mentions).

Net: the multi-dialect layer is functionally complete and verified green on SQLite (1181 tests), PG-wired and CI-backed. The query-builder migration (7.2 + full 10.1) is a follow-up change with its own spec, not a defect in this one.

## Risks / Trade-offs

- **Async ripple through sync helper closures** → The ~14 sync functions that call repos (`refresh()`, `ensureOwnedSession()`, `writeAuditEvent()`, runtime-config fns, registry persistence methods, workspace preHandlers) must become async and gain `await` at every call site within handlers. Mitigated by phasing per module and by `pnpm typecheck` catching missing `await`s each phase.
- **Native build dependency (`better-sqlite3`)** → Adds `python3 make g++` to the Dockerfile deps stage and a native compile in CI. Mitigation: the stage is build-time only; the runtime image carries the compiled artifact. `pg` is pure JS.
- **snake_case→camelCase property access churn** → Every caller touching a row property updates mechanically. Mitigation: `pnpm typecheck` enforces it; done in the same phase as each module's conversion so failures are localized.
- **Behavioral parity across dialects** → Subtle SQL differences (e.g., transaction isolation, implicit type coercion) could produce dialect-specific bugs. Mitigation: `unit-pg` vitest project runs the same suite against a Postgres service container in CI; migration-parity check confirms identical table shapes.
- **Two connection types in a union** → `DrizzleDb` is a union; dialect-specific operations are rare (only migrations and `pragma`/catalog queries) and gated behind `getDialect()`. Repository code uses the common Drizzle query API, which is union-compatible.
- **Postgres test isolation** → SQLite tests isolate via per-test file paths; Postgres tests isolate via per-test schemas (`CREATE SCHEMA` + `SET search_path`). Slight complexity in test setup, contained in a shared helper.

## Migration Plan

- **Deploy/rollback**: Default `DB_DIALECT=sqlite` means existing deployments are unaffected by the rollout; the Drizzle-backed SQLite path produces the same on-disk database. Rollback is reverting the code — no data migration ran. A Postgres deployment is opt-in and starts fresh (provisioned via admin APIs), so there is no SQLite→Postgres data migration step.
- **Test gates**: after each phase — `pnpm typecheck` and `pnpm test:unit` (SQLite) must pass. After Phase 8 — `pnpm vitest run --project unit-pg` (Postgres) must pass in CI.
- **Feature branch**: `feature/orm-drizzle-pg-support`. Phases committed individually with conventional-commit messages.

## Open Questions

- Should `seedFromConfig` be wired into the boot path (it is currently test-only)? It stays test-only in this change; making it a boot step is a separate decision. (Does not affect specs, approach, or tasks.)
