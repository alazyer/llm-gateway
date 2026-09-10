## Why

The gateway's Drizzle persistence layer (`src/db/`) uses a `DrizzleDb` union type (`BetterSQLite3Database<typeof schema> | NodePgDatabase<typeof schema>`) whose members expose dialect-specific method signatures: SQLite has `.run()`, `.all()`, `.get()` (sync-returning) while PostgreSQL has `.execute()` (async-returning). TypeScript cannot reconcile these on a union, so every repository function, migration body, transaction helper, and storage class casts through `unknown` to a hand-maintained `RawSqlDb` structural interface. There are **31 `as unknown as RawSqlDb` casts** across 6 files (repository.ts: 25, ai-chat-repository.ts: 11, ai-chat-audit-repository.ts: 2, transactions.ts: 1, migrations/index.ts: 1, workspace/storage.ts: 1) plus **12 more inline structural casts** in individual migration files (001–013).

This defeats type-safety on every database query: a method-name typo, a signature drift, or a missing `await` would all compile and fail at runtime. The `RawSqlDb` interface itself is hand-maintained and can silently diverge from the actual Drizzle API. The existing design.md (D9) explicitly deferred this as a follow-up change, acknowledging it as a known technical debt.

The `getDialect()` function already exists (`src/db/dialect.ts`) and resolves the dialect once at startup — it does not change during a process lifetime. The repository can branch on it once and use dialect-specific typed clients, eliminating all casts.

## What Changes

- Create a **typed raw-SQL execution layer** (`src/db/raw-client.ts`) that narrows the dialect at construction time and exposes a single concrete `RawSqlClient` interface with typed `run()`, `all()`, `get()`, and `execute()` methods — all returning `Promise`.
- The `RawSqlClient` is constructed once by `openDatabase()` and cached alongside the `DrizzleDb` singleton. It is retrieved via `getRawSqlClient()`.
- Repository functions, migration bodies, transaction helpers, and `DbWorkspaceStorage` call `getRawSqlClient()` instead of `getDatabase() as unknown as RawSqlDb`.
- **Eliminate** all `as unknown as RawSqlDb` casts and all per-file `RawSqlDb` interface definitions.
- **Eliminate** the `RawSqlDb` interface from `src/db/repository.ts`, `src/db/ai-chat-repository.ts`, `src/db/ai-chat-audit-repository.ts`, `src/db/transactions.ts`, `src/db/migrations/index.ts`, and `src/workspace/storage.ts`.
- **Eliminate** the inline structural casts in migration files 001–013.
- The existing `RawSqlDb` interface's method signatures become type-checked against the actual Drizzle API surface — the typed client derives from the real `BetterSQLite3Database` and `NodePgDatabase` types, not from a hand-maintained interface.
- **No behavior change**: the same SQL strings, the same query patterns, the same runtime semantics. This is purely a type-safety refactor.

## Capabilities

### Modified Capabilities

- `persistence`: REQ-PERSIST-010 is modified to require that repository and storage code access the database through a type-safe client whose method signatures are verified by the compiler, not through `unknown` casts. The `RawSqlClient` interface SHALL be derived from the actual Drizzle database types.

## Impact

- **Code**: `src/db/raw-client.ts` (new), `src/db/client.ts` (caches RawSqlClient), `src/db/repository.ts` (25 cast sites), `src/db/ai-chat-repository.ts` (11 cast sites), `src/db/ai-chat-audit-repository.ts` (2 cast sites), `src/db/transactions.ts` (1 cast site), `src/db/migrations/index.ts` (1 cast site + `asRaw` helper), `src/db/migrations/001–013` (12 inline casts), `src/workspace/storage.ts` (1 cast site).
- **APIs**: no external HTTP API changes. No internal repository signature changes — the same functions, same parameters, same return types.
- **Tests**: no test changes required — the runtime behavior is identical. `pnpm typecheck` and `pnpm test:unit` must pass unchanged.
- **Operations**: no env var changes, no deployment changes.

## Non-Goals

- No migration to the Drizzle query builder (`db.select().from(t)`). The raw-SQL `sql\`...\`` pattern remains; only the cast-through-`unknown` is eliminated.
- No replacement of hand-written row types (`src/db/types.ts`) with Drizzle inferred types. That was explicitly deferred by design.md D9 and remains out of scope.
- No removal of `boolToInt`, `fromSqlBool`, `serialise*`, or `nullIfUndefined` helpers — they remain load-bearing under the raw-SQL pattern.
- No external API changes.
- No schema changes.
