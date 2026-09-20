# Tasks

## 1. Create the RawSqlClient typed wrapper

- [x] 1.1 Create `src/db/raw-client.ts`: define the `RawSqlClient` interface (`run`, `all`, `get`, `execute` — all returning `Promise`); implement `createSqliteRawClient(db: BetterSQLite3Database)` wrapping sync methods in `Promise.resolve()`; implement `createPgRawClient(db: NodePgDatabase)` delegating to `.execute()` and mapping `.all`/`.get` from `.rows`; export both factory functions and the interface; verify `pnpm typecheck`
- [x] 1.2 Update `src/db/client.ts`: import the factories; construct the `RawSqlClient` alongside the `DrizzleDb` in `openSqlite()` and `openPostgres()`; cache it in a module-level `rawClientInstance` variable; export `getRawSqlClient(): RawSqlClient` (throws if not opened, mirroring `getDatabase()`); clear it in `closeDatabase()`; verify `pnpm typecheck`

## 2. Convert repository.ts

- [x] 2.1 Replace all 25 `const raw = db as unknown as RawSqlDb` patterns with `const raw = getRawSqlClient()`; delete the per-file `RawSqlDb` interface definition; remove the `import { getDatabase }` where it was only used for the cast (keep if still used for other purposes); verify `pnpm typecheck`
- [x] 2.2 Verify `pnpm test:unit` passes (repository tests, admin tests, model-chain tests, copilot-proxy tests)

## 3. Convert ai-chat-repository.ts

- [x] 3.1 Replace all 11 `const raw = db as unknown as RawSqlDb` patterns with `const raw = getRawSqlClient()`; delete the per-file `RawSqlDb` interface definition; verify `pnpm typecheck`
- [x] 3.2 Verify `pnpm test:unit` passes (ai-chat tests)

## 4. Convert ai-chat-audit-repository.ts

- [x] 4.1 Replace both cast patterns (the `RawSqlDb` interface + `db as unknown as RawSqlDb` in `insertAiChatAuditEvent`, and the inline `{ all(...) }` cast in `findAuditEventById`) with `getRawSqlClient()` / the `RawSqlClient` parameter; delete the per-file `RawSqlDb` interface; update `findAuditEventById` to accept `RawSqlClient` instead of `DrizzleDb`; verify `pnpm typecheck`
- [x] 4.2 Update any callers of `findAuditEventById` to pass `getRawSqlClient()`; verify `pnpm test:unit`

## 5. Convert transactions.ts

- [x] 5.1 Replace `db as unknown as RawSqlDb` with `getRawSqlClient()`; delete the per-file `RawSqlDb` interface; change the `work` callback parameter from `DrizzleDb` to `RawSqlClient`; use `client.run(sql\`BEGIN\`)` / `client.run(sql\`COMMIT\`)` / `client.run(sql\`ROLLBACK\`)`; verify `pnpm typecheck`
- [x] 5.2 Update `runInTransaction` callers in `src/routes/ai-chat.ts` and `src/workspace/storage.ts` and `src/db/seed.ts`: the callback now receives `RawSqlClient` instead of `DrizzleDb`; verify `pnpm typecheck` and `pnpm test:unit`

## 6. Convert migrations/index.ts

- [x] 6.1 Change `Migration.up` signature from `(db: DrizzleDb) => Promise<void>` to `(client: RawSqlClient) => Promise<void>`; delete the per-file `RawSqlDb` interface; delete the `asRaw()` helper; use `getRawSqlClient()` in `getCurrentVersion` and `runMigrations` instead of `asRaw(db)`; pass `client` to `migration.up(client)`; verify `pnpm typecheck`
- [x] 6.2 Update `getCurrentVersion` to use `client.all()` / `client.execute()` directly (no cast); verify `pnpm typecheck`

## 7. Convert migration files 001–013

- [x] 7.1 Update each migration 001–013: change `up(db)` to `up(client)`; replace `const raw = db as unknown as { run(query: ...): Promise<unknown> }` with direct `client.run(sql\`...\`)` calls; remove the inline cast; update import from `import type { Migration } from "./index.js"` (unchanged — `Migration.up` already changed); verify `pnpm typecheck`
- [x] 7.2 Update `src/db/migrations/013-postgres-baseline.ts`: replace the inline structural cast with direct `client.run()` / `client.execute()` calls; verify `pnpm typecheck`
- [x] 7.3 Verify `pnpm test:unit` passes (migration tests, especially `tests/db/migrations.test.ts`)

## 8. Convert workspace/storage.ts

- [x] 8.1 Replace the private `raw()` method to return `getRawSqlClient()`; delete the per-file `RawSqlDb` interface; remove the `as unknown as RawSqlDb` cast; verify `pnpm typecheck`
- [x] 8.2 Update `findAuditEventById` callers in tests that pass `DrizzleDb` — they now pass `getRawSqlClient()`; verify `pnpm test:unit` passes (workspace tests)

## 9. Verify and clean up

- [x] 9.1 Run `rg -n 'as unknown as RawSqlDb' src/` and confirm zero matches; run `rg -n 'as unknown as \{' src/db/` and confirm zero matches in migration files; verify `pnpm typecheck` and `pnpm test:unit` pass
- [x] 9.2 Verify `pnpm vitest run --project unit-pg` passes in CI (Postgres path); if no Postgres server available locally, confirm the code routes correctly (same as prior behavior)
