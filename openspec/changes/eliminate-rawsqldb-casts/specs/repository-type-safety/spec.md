## MODIFIED Requirements

### Requirement: REQ-PERSIST-010: Type-safe repository data access
The gateway SHALL provide a repository layer that abstracts database reads and writes through a type-safe client whose method signatures are verified by the TypeScript compiler against the actual Drizzle ORM API. Repository functions SHALL be `async`, returning `Promise`s. The gateway SHALL NOT use `as unknown as` casts to access database query methods. A single `RawSqlClient` interface, derived from the actual `BetterSQLite3Database` and `NodePgDatabase` types, SHALL be the canonical interface for raw-SQL execution across all repository, migration, transaction, and storage code. The `RawSqlClient` SHALL expose `run()`, `all()`, `get()`, and `execute()` methods, all returning `Promise`s, so that a single async code path serves both dialects without dialect-conditional casting.

The `AppConfig` runtime object SHALL be populated from database state. API key values SHALL continue to be resolved from environment variables at runtime (only the `api_key_env` column is stored in the database, never the resolved key value). Missing runtime secret values SHALL surface as inference-path failures for affected targets, not as startup failure.

**Rationale**: `as unknown as` casts defeat compile-time type checking on every database query — a method-name typo, a signature drift, or a missing `await` would compile and fail at runtime. A typed client constructed at the dialect branch point provides the same raw-SQL execution surface with compiler-verified method signatures, eliminating 43+ cast sites across 19 files.

#### Scenario: No `as unknown as` casts in database query code
- **WHEN** the gateway's repository, migration, transaction, or storage code executes a raw-SQL query
- **THEN** the code SHALL call methods on a `RawSqlClient` instance whose type is verified by the TypeScript compiler
- **AND** the code SHALL NOT use `as unknown as` to access `.run()`, `.all()`, `.get()`, or `.execute()` methods

#### Scenario: RawSqlClient constructed at dialect branch point
- **WHEN** `openDatabase()` is called
- **THEN** the gateway SHALL construct a `RawSqlClient` that wraps the dialect-specific Drizzle connection
- **AND** the `RawSqlClient` SHALL be cached as a singleton alongside the `DrizzleDb` connection
- **AND** `getRawSqlClient()` SHALL return the cached client or throw if the database has not been opened

#### Scenario: Uniform async interface on both dialects
- **WHEN** the gateway runs with `DB_DIALECT=sqlite`
- **THEN** the `RawSqlClient` SHALL wrap the synchronous `BetterSQLite3Database` methods in `Promise`-returning wrappers
- **AND** the methods SHALL have the same signatures as when running with `DB_DIALECT=postgres`

#### Scenario: Repository functions are async on SQLite
- **WHEN** the gateway runs with `DB_DIALECT=sqlite`
- **THEN** every repository function SHALL return a `Promise` and SHALL be `await`ed at call sites

#### Scenario: Repository functions are async on PostgreSQL
- **WHEN** the gateway runs with `DB_DIALECT=postgres`
- **THEN** the same repository functions SHALL be used without modification
- **AND** queries SHALL execute against the PostgreSQL connection pool

#### Scenario: Requirement behavior is enforced
- **WHEN** the gateway evaluates this requirement
- **THEN** the gateway SHALL enforce the behavior described by this requirement

### Requirement: REQ-PERSIST-011: RawSqlClient method semantics
The `RawSqlClient` SHALL expose the following methods, all returning `Promise`s:

| Method | SQLite Behavior | PostgreSQL Behavior |
|--------|-----------------|---------------------|
| `run(query)` | Delegates to `BetterSQLite3Database.run()`, wrapped in `Promise.resolve()` | Delegates to `NodePgDatabase.execute()`, discards rows |
| `all<T>(query)` | Delegates to `BetterSQLite3Database.all()`, wrapped in `Promise.resolve()` | Delegates to `NodePgDatabase.execute()`, returns `result.rows` |
| `get<T>(query)` | Delegates to `BetterSQLite3Database.get()`, wrapped in `Promise.resolve()` | Delegates to `NodePgDatabase.execute()`, returns first row of `result.rows` |
| `execute<T>(query)` | Aliased to `run()`, returns `{ rows: [] }` | Delegates to `NodePgDatabase.execute()`, returns `{ rows: T[] }` |

**Rationale**: SQLite's `BetterSQLite3Database` exposes `.run()`, `.all()`, `.get()` (synchronous); PostgreSQL's `NodePgDatabase` exposes `.execute()` (async). The client normalizes both into a single async interface so callers write one code path.

#### Scenario: SQLite run returns a Promise
- **WHEN** `RawSqlClient.run(sql\`DELETE FROM models WHERE name = ${name}\`)` is called on SQLite
- **THEN** the method SHALL return a `Promise` that resolves to the `better-sqlite3` `RunResult`
- **AND** the underlying query SHALL execute synchronously

#### Scenario: PostgreSQL all returns rows
- **WHEN** `RawSqlClient.all(sql\`SELECT * FROM models\`)` is called on PostgreSQL
- **THEN** the method SHALL return a `Promise` that resolves to an array of rows
- **AND** the rows SHALL come from the `execute()` result's `rows` property

#### Scenario: PostgreSQL execute returns rows object
- **WHEN** `RawSqlClient.execute(sql\`SELECT table_name FROM information_schema.tables\`)` is called on PostgreSQL
- **THEN** the method SHALL return a `Promise` that resolves to `{ rows: T[] }`

#### Scenario: SQLite execute alias returns empty rows
- **WHEN** `RawSqlClient.execute(sql\`CREATE TABLE ...\`)` is called on SQLite
- **THEN** the method SHALL return a `Promise` that resolves to `{ rows: [] }`

### Requirement: REQ-PERSIST-012: Migration interface uses RawSqlClient
The `Migration` interface SHALL define `up` as a function that receives a `RawSqlClient` and returns `Promise<void>`. Migration bodies SHALL call `client.run(sql\`...\`)` directly without inline structural casts. The migration runner SHALL pass the `RawSqlClient` to each migration's `up` function.

**Rationale**: Eliminates the 12+ inline `as unknown as { run(...) }` casts in migration files 001–013. The migration runner already has access to the `RawSqlClient` via `getRawSqlClient()`.

#### Scenario: Migration receives RawSqlClient
- **WHEN** the migration runner calls `migration.up(client)`
- **THEN** the `client` parameter SHALL be a `RawSqlClient` instance
- **AND** the migration body SHALL call `client.run(sql\`...\`)` without any `as unknown as` cast

#### Scenario: Migration runner uses RawSqlClient for transaction control
- **WHEN** the migration runner wraps a migration in `BEGIN` / `COMMIT` / `ROLLBACK`
- **THEN** the runner SHALL call `client.run(sql\`BEGIN\`)` on the `RawSqlClient`
- **AND** SHALL NOT cast the `DrizzleDb` union to a structural `RawSqlDb` interface

### Requirement: REQ-PERSIST-013: Transaction helper uses RawSqlClient
The `runInTransaction<T>` helper SHALL use `getRawSqlClient()` for `BEGIN` / `COMMIT` / `ROLLBACK` statements. The `work` callback SHALL receive a `RawSqlClient` parameter (not `DrizzleDb`). The callback SHALL issue raw-SQL queries via the `RawSqlClient`.

**Rationale**: Eliminates the cast in `src/db/transactions.ts`. The transaction is open on the underlying connection, so the callback's `RawSqlClient` (which wraps the same connection) executes within the transaction.

#### Scenario: Transaction callback receives RawSqlClient
- **WHEN** `runInTransaction(async (tx) => { ... })` is called
- **THEN** the `tx` parameter SHALL be a `RawSqlClient`
- **AND** `BEGIN` / `COMMIT` / `ROLLBACK` SHALL be issued via `RawSqlClient.run()`

#### Scenario: Transaction rollback on error
- **WHEN** the `work` callback throws
- **THEN** `runInTransaction` SHALL call `RawSqlClient.run(sql\`ROLLBACK\`)` as best-effort rollback
- **AND** the original error SHALL propagate to the caller
