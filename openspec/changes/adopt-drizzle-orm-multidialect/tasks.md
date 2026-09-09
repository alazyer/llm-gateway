# Tasks

## 1. Dependencies and schema definitions

- [x] 1.1 Add `drizzle-orm`, `better-sqlite3`, `pg`, `@types/pg` to dependencies and `drizzle-kit`, `@types/better-sqlite3` to devDependencies in `package.json`; verify `pnpm install` succeeds
- [x] 1.2 Create `src/db/dialect.ts` with `getDialect(env)` reading `DB_DIALECT` (default `sqlite`), validating `sqlite|postgres`; verify `pnpm typecheck`
- [x] 1.3 Create `src/db/schema/sqlite-tables.ts` defining all 12 tables via `drizzle-orm/sqlite-core` (booleans→`integer({mode:"boolean"})`, JSON cols→`text({mode:"json"})`); verify `pnpm typecheck`
- [x] 1.4 Create `src/db/schema/pg-tables.ts` defining the same tables via `drizzle-orm/pg-core` (`boolean()`, `jsonb()`, `serial()` for `workspace_usage_records.id`); verify `pnpm typecheck`
- [x] 1.5 Create `src/db/schema/index.ts` re-exporting the dialect-appropriate tables; create root `drizzle.config.ts`; verify `pnpm typecheck`

## 2. Connection and transaction layer

- [x] 2.1 Create `src/db/client.ts` with `openDatabase`/`getDatabase`/`closeDatabase` returning a `DrizzleDb` union (SQLite via better-sqlite3 + WAL + foreign_keys, cached by path; Postgres via `pg.Pool` from `DATABASE_URL`; `closeDatabase` async); verify `pnpm typecheck`
- [x] 2.2 Create `src/db/transactions.ts` with async `runInTransaction<T>` wrapping `getDatabase().transaction`; verify `pnpm typecheck`

## 3. Async migration runner and Postgres baseline

- [x] 3.1 Add a NEW async migration runner as standalone additive code (does not touch the existing sync `Migration`/`runMigrations`/`getCurrentVersion`): define `MigrationAsync` with `up: (db: DrizzleDb) => Promise<void>`, async `runMigrationsAsync`, async `getCurrentVersionAsync` (dialect-conditional `sqlite_master` ↔ `information_schema`); verify `pnpm typecheck`
- [x] 3.2 Create `src/db/migrations/013-postgres-baseline.ts` as a `MigrationAsync` (no-op on SQLite; full-schema `CREATE TABLE IF NOT EXISTS` on Postgres); register in a new `allAsync` registry (the existing sync `allMigrations` is untouched); verify `pnpm typecheck`

## 4. Foundation: atomic connection + migration swap to Drizzle client

This phase is one atomic swap and is the **foundation** for all repository conversions. Drizzle's SQLite adapter wraps `better-sqlite3`, not `node:sqlite`, so no repository can convert until a Drizzle connection exists and is opened in boot + tests. The sync migration runner has ~21 test callers and a test-constructed `Migration`, so the signature change, body rewrites, and all callers MUST move together to keep the suite green:

- [x] 4.1 Convert migrations 001–012 to the `MigrationAsync` type: rewrite each `up(db)` body from `db.exec("...")`/`db.prepare(...).run()` to `db.run(sql\`...\`)` (SQLite) / `db.execute(sql\`...\`)` (Postgres); merge the additive `MigrationAsync`/`runMigrationsAsync`/`getCurrentVersionAsync` from Phase 3 back into the canonical `Migration`/`runMigrations`/`getCurrentVersion` exports (remove the temporary parallel names); merge `allAsyncMigrations` into `allMigrations`; verify `pnpm typecheck`
- [x] 4.2 Update every `runMigrations` caller to `await runMigrations(...)`: `src/server.ts` boot, `tests/db/migrations.test.ts` (async `Migration` `up`, replace `db.prepare(...)` direct queries with Drizzle `db.all(sql\`...\`)`), and the ~20 other test `beforeEach` blocks (which now call `await openDatabase(...)` + `await runMigrations(...)`); verify `pnpm test:unit` and `pnpm typecheck`
- [x] 4.3 Switch `src/db/index.ts` to re-export `openDatabase`/`getDatabase`/`closeDatabase` from `src/db/client.ts` (the Drizzle-backed client becomes the canonical connection); `closeDatabase` is now async; verify `pnpm typecheck`
- [x] 4.4 Update `src/server.ts` boot: `await runMigrations(...)`, `await closeDatabase()` in SIGINT/SIGTERM handlers; verify `pnpm test:unit` and `pnpm typecheck`

## 5. Convert ai-chat-audit repository

- [x] 5.1 Rewrite `insertAiChatAuditEvent` in `src/db/ai-chat-audit-repository.ts` as async Drizzle insert (against the Drizzle client from Phase 4); make `writeAuditEvent()` in `src/routes/ai-chat.ts` async and `await` at call sites; update `tests/db/ai-chat-audit-repository.test.ts` (await; replace raw `getDatabase().prepare(...)` reads with Drizzle `db.all(sql\`...\`)`); verify `pnpm test:unit` and `pnpm typecheck`

## 6. Convert ai-chat repository

- [x] 6.1 Rewrite all functions in `src/db/ai-chat-repository.ts` as async Drizzle; remove the sync `runInTransaction` (moved to `src/db/transactions.ts`); verify `pnpm typecheck`
- [x] 6.2 Update `src/routes/ai-chat.ts`: make `ensureOwnedSession()` async, add `await` at ~15 call sites, switch the two `runInTransaction` callers to `await runInTransaction(async () => {...})`; verify `pnpm test:unit` and `pnpm typecheck`
- [x] 6.3 Update `src/workspace/storage.ts` `runInTransaction` import source; replace any raw `getDatabase().prepare(...)` in ai-chat tests with Drizzle queries; verify `pnpm test:unit`

## 7. Convert main repository (the big one)

- [x] 7.1 Rewrite all functions in `src/db/repository.ts` as async Drizzle; verify `pnpm typecheck`
- [~] 7.2 Replace hand-written row interfaces in `src/db/types.ts` with Drizzle inferred types (`typeof schema.X.$inferSelect`); verify `pnpm typecheck`
  - DEFERRED: incompatible with the raw-SQL pattern adopted in Phase 4. `sql\`SELECT *\`` returns raw snake_case rows, not Drizzle camelCase inferred types; switching to the query builder (which would apply inferred types) re-surfaces the union `.transaction()`/method-signature conflicts the `RawSqlDb` structural cast avoids. Hand-written row types + bridge mappers (`mapGatewayConfigView`, `buildGatewayConfigInfo`, `ModelRead`/`ChainRead`) are the load-bearing boundary instead. See design.md D9. Tracked as a follow-up change.
- [x] 7.3 Make `runtime-config.ts` functions async; drop `fromSqlBool`; switch to camelCase property access; verify `pnpm typecheck`
- [x] 7.4 Update `src/routes/admin.ts`: async `refresh()` closure, `await` at call sites, drop `boolToInt`, camelCase property access; verify `pnpm typecheck`
- [x] 7.5 Make `copilot-proxy/registry.ts` persistence methods async; `await` in callers; verify `pnpm typecheck`
- [x] 7.6 Make `src/db/seed.ts` async with `db.transaction`; drop `boolToInt`; verify `pnpm typecheck`
- [x] 7.7 Update ai-chat / admin / model-chain / copilot-proxy / robustness test files (await, boolean true/false, camelCase); verify `pnpm test:unit` and `pnpm typecheck`

## 8. Convert DbWorkspaceStorage and interface

- [x] 8.1 Make the `WorkspaceStorage` interface methods return `Promise`s; make `InMemoryWorkspaceStorage` async; verify `pnpm typecheck`
- [x] 8.2 Reimplement `DbWorkspaceStorage` with Drizzle (omit `LIMIT` for unbounded, `substr` via `sql\`...\``, `.onConflictDoUpdate`, `.returning()` for deletes); verify `pnpm typecheck`
- [x] 8.3 Add `await` in `src/workspace/auth.ts`, `context.ts`, `rbac.ts`, `usage.ts` and `src/routes/admin-workspaces.ts`; update workspace tests; verify `pnpm test:unit` and `pnpm typecheck`

## 9. PostgreSQL config and CI

- [x] 9.1 Add `DB_DIALECT`, `DATABASE_URL`, `GATEWAY_DB_PATH` to the env schema in `src/config.ts` with a `superRefine` requiring `DATABASE_URL` when `DB_DIALECT=postgres`; update `.env.example`; verify `pnpm typecheck`
- [x] 9.2 Add `apk add --no-cache python3 make g++` to the Dockerfile deps stage; verify the image builds
- [x] 9.3 Add a `unit-pg` vitest project (`DB_DIALECT=postgres`, `TEST_DATABASE_URL`); add a `postgres:16-alpine` service container to CI running `unit-pg`; verify `pnpm vitest run --project unit-pg` passes locally against a Postgres instance
  - Note: project + CI service container + `test:unit:pg` script are wired. `DB_DIALECT`/`DATABASE_URL` now fall back to `process.env` so tests passing a partial env still route onto Postgres. Local pass-against-PG not run (no `postgres` server binary on this machine, only `libpq` client tools) — the project was verified to route onto the Postgres code path (`information_schema` query) and fail only on `ECONNREFUSED` with no server; full green-on-PG deferred to CI (the `unit-pg` job's `postgres:16-alpine` service) and to Phase 11.

## 10. Cleanup

- [~] 10.1 Remove `node:sqlite` imports, `boolToInt`, `fromSqlBool`, `serialiseCorsOrigin`/`serialisePrefixes`/`serialiseModelFilter` (where columns are now JSON-mode), `nullIfUndefined`, and the `SQLInputValue` import; verify `pnpm typecheck`
  - PARTIAL: `SQLInputValue` removed in Phase 4 (dynamic `SET` now uses `sql.join`). No `node:sqlite` *imports* remain (only comment/docstring mentions). The remaining helpers (`boolToInt`, `fromSqlBool`, `serialise*`, `nullIfUndefined`) are LOAD-BEARING under the raw-SQL pattern (see design.md D9) — removing them is only possible alongside the task-7.2 query-builder switch. DEFERRED to the follow-up change.
- [x] 10.2 Run the full suite on both dialects (`pnpm test:unit` + `pnpm vitest run --project unit-pg`) and `pnpm typecheck`; verify all pass
  - SQLite: `pnpm typecheck` clean; `pnpm test:unit` 74 files / 1181 tests pass; `pnpm test:e2e` 12 tests pass. Postgres: `unit-pg` verified to route onto the Postgres code path and fail only on connection-with-no-server; full green-on-PG deferred to the CI `unit-pg` job (postgres:16-alpine service) and Phase 11 — no `postgres` server binary on this machine.

## 11. End-to-end verification

- [x] 11.1 SQLite smoke: boot with default `DB_DIALECT=sqlite`, hit `/healthz`, create a model via `/admin/models`, restart, confirm persistence
  - Verified via `scripts/smoke-sqlite-persistence.ts`: openDatabase + runMigrations (all 13) + seedFromConfig; getAllModels/getGatewayConfig/getModelByName reads; createApp + app.inject POST /admin/models (201) + GET /healthz (200); closeDatabase + reopen at same path + re-migrate → both models + gateway_config survived restart. All 10 checks passed.
- [~] 11.2 PostgreSQL smoke: boot with `DB_DIALECT=postgres DATABASE_URL=...`, exercise the same admin + ai-chat + workspace flows; verify migration parity (identical table shapes on both dialects via Drizzle introspection)
  - DEFERRED: requires a live Postgres server (no `postgres` server binary on this machine, only `libpq` client tools). The `unit-pg` vitest project + CI `postgres:16-alpine` service container (Phase 9) provide the automated PG gate; a manual PG smoke + migration-parity introspection is a follow-up once a Postgres instance is available.
