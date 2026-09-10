## Context

The gateway persists all state through Drizzle ORM against either SQLite (`better-sqlite3`) or PostgreSQL (`node-postgres`), selected at startup via `DB_DIALECT`. The connection singleton (`src/db/client.ts`) returns a `DrizzleDb` union type:

```ts
type DrizzleDb = BetterSQLite3Database<typeof schema> | NodePgDatabase<typeof schema>;
```

`BetterSQLite3Database` extends `BaseSQLiteDatabase<'sync', RunResult>`, which exposes:
- `run(query): RunResult` (sync)
- `all<T>(query): T[]` (sync)
- `get<T>(query): T` (sync)

`NodePgDatabase` extends `PgDatabase`, which exposes:
- `execute<TRow>(query): PgRaw<PgQueryResultKind<...>>` (async)

TypeScript cannot reconcile `.run()` / `.all()` / `.get()` (SQLite-only, sync) with `.execute()` (PG-only, async) on the union. Today, every query site casts through `unknown` to a hand-maintained `RawSqlDb` structural interface:

```ts
const db = getDatabase();
const raw = db as unknown as RawSqlDb;
await raw.run(sql`...`);
```

The `RawSqlDb` interface is redeclared independently in 6 files (`repository.ts`, `ai-chat-repository.ts`, `ai-chat-audit-repository.ts`, `transactions.ts`, `migrations/index.ts`, `workspace/storage.ts`), each with slightly different method signatures. The migration files 001–013 each inline their own one-off structural cast. These can silently diverge from the actual Drizzle API.

The dialect is resolved once at startup by `getDialect()` and does not change during a process lifetime. The `schema/index.ts` module already uses this to select dialect-appropriate table definitions at load time. The same pattern can narrow the database client.

## Goals / Non-Goals

**Goals:**
- Eliminate every `as unknown as RawSqlDb` cast and every inline structural cast from the codebase.
- Provide a single type-safe client whose method signatures are verified by the compiler against the actual Drizzle API.
- Keep the raw-SQL `sql\`...\`` query pattern — no migration to the query builder.
- No runtime behavior change.
- No test changes required.

**Non-Goals:**
- No migration to Drizzle query builder (deferred to a future change).
- No replacement of hand-written row types with Drizzle inferred types (deferred by D9).
- No removal of `boolToInt`/`fromSqlBool`/`serialise*`/`nullIfUndefined` helpers.
- No external API changes.

## Decisions

### D1. Typed RawSqlClient wrapper (not Drizzle query builder, not generic dispatch)

**Chosen: A typed wrapper that narrows the dialect at construction time.**

`openDatabase()` already branches on `getDialect()` to create either a `BetterSQLite3Database` or a `NodePgDatabase`. At the same branch point, we construct a `RawSqlClient` that wraps the dialect-specific connection and exposes typed methods:

```ts
export interface RawSqlClient {
  run(query: SQLWrapper | string): Promise<unknown>;
  all<T = unknown>(query: SQLWrapper | string): Promise<T[]>;
  get<T = unknown>(query: SQLWrapper | string): Promise<T | undefined>;
  execute<T = unknown>(query: SQLWrapper | string): Promise<{ rows: T[] }>;
}
```

For SQLite: `.run()`, `.all()`, `.get()` delegate to the underlying `BetterSQLite3Database` methods. Since `better-sqlite3` is synchronous, the methods return immediately but are wrapped in `Promise.resolve()` to match the async interface. `.execute()` is aliased to `.run()` (both exist at runtime on SQLite).

For PostgreSQL: `.execute()` delegates to `NodePgDatabase.execute()`. `.run()` is aliased to `.execute()`. `.all()` calls `.execute()` and returns `.rows`. `.get()` calls `.execute()` and returns the first row.

The client is constructed once alongside the `DrizzleDb` singleton and cached. `getRawSqlClient()` returns it (throws if not opened, mirroring `getDatabase()`).

**Rationale:** This eliminates every `as unknown as` cast in a single architectural seam. The compiler verifies that the methods exist on the actual Drizzle types. The `RawSqlClient` interface replaces all 6+ per-file `RawSqlDb` definitions.

**Alternatives rejected:**
- *Drizzle query builder migration* (`db.select().from(t).where(...)`) — re-surfaces the union method-signature conflicts that D9 explicitly avoided, touches every query function + every test helper, and is a much larger change. Out of scope.
- *Generic `dispatch<T>(sqlite, pg)` helper* — adds a function call per query and doesn't eliminate the need for a typed interface; the dispatch function itself would still need casts.
- *Type-narrowing `DrizzleDb` to a common base* — no common base exposes both `.all()` and `.execute()`; `BaseSQLiteDatabase` and `PgDatabase` have no shared ancestor with these methods.

### D2. SQLite sync→async wrapping

`better-sqlite3` is synchronous. `BetterSQLite3Database.run()` returns `RunResult` directly. The `RawSqlClient` wraps these in `Promise.resolve()` so the interface is uniformly `Promise`-returning. This has no measurable performance impact (the sync result is resolved on the next microtask) and matches the existing pattern where every repository function is already `async`.

### D3. SQLite `.execute()` aliasing

PostgreSQL's `.execute()` returns `{ rows: T[] }`. SQLite has no `.execute()`. The SQLite `RawSqlClient` implementation aliases `.execute()` to `.run()` and wraps the result as `{ rows: [] }` (SQLite DDL/DML statements don't return rows). Migration code that calls `.execute()` on PostgreSQL and `.run()` on SQLite via the `RawSqlClient` will use the same method name, with the client handling the dialect difference.

For the migration runner's dialect-conditional version detection (`getCurrentVersion`), the code already branches on `getDialect()` — it calls `raw.execute()` on PostgreSQL and `raw.all()` on SQLite. With the `RawSqlClient`, this branching is preserved (the runner calls `.execute()` or `.all()` based on dialect), but both methods exist on the client so no cast is needed.

### D4. Migration files use the client directly

Each migration 001–013 currently does:
```ts
const raw = db as unknown as { run(query: ReturnType<typeof sql>): Promise<unknown> };
```

After the change, the migration runner passes the `RawSqlClient` (or the `DrizzleDb`, with the migration body calling `getRawSqlClient()`) and migrations call `client.run(sql\`...\`)` directly. The `Migration` interface's `up` function signature changes from `(db: DrizzleDb) => Promise<void>` to `(client: RawSqlClient) => Promise<void>`, or the migration body receives `DrizzleDb` and calls `getRawSqlClient()` internally.

**Chosen:** Change `Migration.up` to receive `RawSqlClient` — the runner already has it, and migrations never use the Drizzle query builder (only `sql\`...\``). This is cleaner than passing `DrizzleDb` and having each migration call `getRawSqlClient()`.

### D5. Transactions use the client

`runInTransaction<T>(work)` currently casts `getDatabase()` to `RawSqlDb` for `BEGIN`/`COMMIT`/`ROLLBACK`. After the change, it calls `getRawSqlClient().run(sql\`BEGIN\`)`. The `work` callback receives `RawSqlClient` (not `DrizzleDb`) since it only issues raw SQL. This means the callback signature changes from `(tx: DrizzleDb) => Promise<T>` to `(tx: RawSqlClient) => Promise<T>`.

**Trade-off:** Callers that receive `tx` in the callback must use `RawSqlClient` methods, not `DrizzleDb` methods. Today's callers (`ai-chat.ts`, `DbWorkspaceStorage`) only issue raw SQL via the client, so this is compatible. If a future caller needs the Drizzle query builder inside a transaction, they can call `getDatabase()` (the singleton) directly — the transaction is open on the connection, not on a separate transaction object.

### D6. `DbWorkspaceStorage.raw()` method uses the client

`DbWorkspaceStorage` has a private `raw()` method that returns `getDatabase() as unknown as RawSqlDb`. After the change, it returns `getRawSqlClient()`. The `RawSqlDb` interface in `storage.ts` is deleted.

## Risks / Trade-offs

- **Migration `up` signature change** → The `Migration` interface changes from `up: (db: DrizzleDb) => Promise<void>` to `up: (client: RawSqlClient) => Promise<void>`. This touches 13 migration files (mechanical: change `db` parameter to `client`, remove the inline cast, call `client.run(...)` instead of `raw.run(...)`). Risk is low — migrations are only called from the runner and tests. Tests that construct fake migrations update the parameter type.
- **`runInTransaction` callback signature change** → The `work` callback type changes from `(tx: DrizzleDb) => Promise<T>` to `(tx: RawSqlClient) => Promise<T>`. This touches ~3 call sites in `ai-chat.ts` and `DbWorkspaceStorage`. Risk is low — the callers only use raw SQL.
- **SQLite `.execute()` semantics** → SQLite's `.execute()` alias returns `{ rows: [] }` (no rows). If migration code expects rows from `.execute()` on SQLite, it would break. Today's migration code only uses `.execute()` on PostgreSQL (dialect-branched); on SQLite it uses `.all()` / `.run()`. So this is safe.
- **No test changes** → The runtime behavior is identical (same SQL, same query execution, same results). Tests that assert on specific return values from repository functions are unaffected. Tests that construct fake `Migration` objects update the `up` parameter type.

## Migration Plan

- **Deploy/rollback**: Pure type-safety refactor; no runtime behavior change. Default `DB_DIALECT=sqlite` is unaffected. Rollback is reverting the code.
- **Test gates**: After the change — `pnpm typecheck` and `pnpm test:unit` (SQLite) must pass. `pnpm vitest run --project unit-pg` (Postgres) must pass in CI.
- **Feature branch**: `feat/eliminate-rawsqldb-casts`. Single commit (or small atomic commits per file group) with conventional-commit messages.

## Open Questions

- Should `RawSqlClient` also expose `.$client` (the underlying `better-sqlite3` `Database` or `pg` `Pool`) for the `closeDatabase()` shutdown path? Today, `closeSqlite()` in `client.ts` already casts to `{ $client?: { close?: () => void } }` — this cast could also be eliminated, but it's in the connection-lifecycle code, not the query path, and is lower risk. Decision: leave it for now; it's a single cast in connection lifecycle, not in the query path.
