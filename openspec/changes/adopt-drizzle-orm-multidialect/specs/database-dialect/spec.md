## Purpose

Define how the gateway selects its persistence dialect at startup and the connection-management contract that each supported dialect must satisfy, so that one data-access code path serves every dialect.

## ADDED Requirements

### Requirement: Dialect selection at startup
The gateway SHALL select a persistence dialect from the `DB_DIALECT` environment variable. The supported values SHALL be `sqlite` (default) and `postgres`. An unsupported value SHALL fail startup with a clear error before any database connection is opened.

**Rationale**: Operators running a single-process deployment keep the zero-config SQLite default; operators needing an external managed database opt in via `DB_DIALECT=postgres`.

#### Scenario: Default dialect is SQLite
- **WHEN** `DB_DIALECT` is unset and the gateway starts
- **THEN** the gateway SHALL use the `sqlite` dialect
- **AND** the gateway SHALL NOT require a `DATABASE_URL`

#### Scenario: PostgreSQL opt-in
- **WHEN** `DB_DIALECT=postgres` is set and the gateway starts
- **THEN** the gateway SHALL use the `postgres` dialect
- **AND** the gateway SHALL require a non-empty `DATABASE_URL` connection string

#### Scenario: Unsupported dialect rejected
- **WHEN** `DB_DIALECT` is set to any value other than `sqlite` or `postgres`
- **THEN** the gateway SHALL fail startup with an error naming the invalid value and the supported values
- **AND** the gateway SHALL NOT open a database connection

### Requirement: One async data-access code path for all dialects
The gateway SHALL expose a single repository API whose functions are `async` and return `Promise`s, regardless of the selected dialect. There SHALL NOT be a dialect-conditional sync/async branch in repository code.

**Rationale**: A synchronous PostgreSQL driver does not exist; maintaining a separate synchronous path for SQLite would double the test matrix and force dialect-conditional logic in route handlers.

#### Scenario: Repository functions are async on SQLite
- **WHEN** the gateway runs with `DB_DIALECT=sqlite`
- **THEN** every repository function SHALL return a `Promise` and SHALL be `await`ed at call sites

#### Scenario: Repository functions are async on PostgreSQL
- **WHEN** the gateway runs with `DB_DIALECT=postgres`
- **THEN** the same repository functions SHALL be used without modification
- **AND** queries SHALL execute against the PostgreSQL connection pool

### Requirement: Connection lifecycle per dialect
The gateway SHALL open a single shared database connection (or pool) on startup and close it on shutdown. The connection-management contract SHALL differ by dialect:
- For `sqlite`: a file-based connection opened at the path from `GATEWAY_DB_PATH` (default `./data/gateway.db`), with write-ahead logging and foreign-key enforcement enabled, cached as a singleton keyed by the resolved path so test isolation with distinct paths is preserved.
- For `postgres`: a connection pool opened from the `DATABASE_URL` connection string, cached as a singleton.

Closing the connection SHALL be awaited on shutdown so pending pool connections are released.

#### Scenario: SQLite singleton cached by path
- **WHEN** `openDatabase` is called twice with the same `GATEWAY_DB_PATH`
- **THEN** the gateway SHALL return the same connection instance without reopening

#### Scenario: SQLite path switch reopens connection
- **WHEN** `openDatabase` is called with a different `GATEWAY_DB_PATH` than the current singleton
- **THEN** the gateway SHALL close the existing connection and open a new one at the requested path

#### Scenario: PostgreSQL requires connection string
- **WHEN** `DB_DIALECT=postgres` is set and `DATABASE_URL` is unset or empty
- **THEN** the gateway SHALL fail startup before opening a pool

#### Scenario: Shutdown releases the pool
- **WHEN** the gateway receives a shutdown signal (SIGINT or SIGTERM)
- **THEN** the gateway SHALL await connection/pool close before exiting

### Requirement: Portable SQL semantics
Repository and storage code SHALL avoid dialect-specific SQL constructs that differ in behavior between SQLite and PostgreSQL. Where a construct is dialect-specific, the code SHALL use a portable alternative:
- Unbounded result sets SHALL omit the `LIMIT` clause rather than using a negative limit.
- Date-prefix extraction SHALL use `substr` (portable to both dialects).
- Upserts SHALL use the ORM's conflict-resolution API rather than hand-written `ON CONFLICT` SQL.
- Affected-row counts after deletes SHALL be obtained via the ORM's returning clause rather than a driver-specific `.changes` property.

#### Scenario: No negative LIMIT is emitted
- **WHEN** a query is built without an explicit limit
- **THEN** the generated SQL SHALL NOT contain a negative `LIMIT` value

#### Scenario: Affected rows detected portably
- **WHEN** a delete operation needs to report whether any row was removed
- **THEN** the gateway SHALL determine this via the ORM returning clause rather than a SQLite-specific `.changes` property
