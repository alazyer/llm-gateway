## MODIFIED Requirements

### Requirement: REQ-MIGRATE-007: Migration version tracking
Schema migrations SHALL be tracked in a `schema_migrations` table with a single `version INTEGER PRIMARY KEY` column. Each migration SHALL insert a row upon successful completion. Version detection SHALL be dialect-aware: the gateway SHALL detect whether `schema_migrations` exists using the selected dialect's catalog (SQLite `sqlite_master`; PostgreSQL `information_schema`), and SHALL query `SELECT MAX(version) FROM schema_migrations` to determine the current version. A database with no `schema_migrations` table SHALL be treated as version 0.

#### Scenario: Requirement behavior is enforced
- **WHEN** the gateway evaluates this requirement
- **THEN** the gateway SHALL enforce the behavior described by this requirement

### Requirement: REQ-MIGRATE-008: Sequential migration application
Migrations SHALL be numbered sequentially (1, 2, 3, ...). On startup, the gateway SHALL determine the current version from `schema_migrations` and SHALL apply all migrations with version greater than that value, in ascending order, each within its own transaction. Migration application SHALL be `async` to support both dialects. A migration failure SHALL roll back that migration's transaction, leave the database at the last successful version, and halt startup.

#### Scenario: Requirement behavior is enforced
- **WHEN** the gateway evaluates this requirement
- **THEN** the gateway SHALL enforce the behavior described by this requirement

## ADDED Requirements

### Requirement: PostgreSQL baseline migration
For the `postgres` dialect, a baseline migration SHALL create the full current schema (every table defined by the persistence requirements) using PostgreSQL-native types on a fresh database. This baseline migration SHALL be a no-op on the `sqlite` dialect (existing SQLite databases already carry the schema from earlier migrations) so that a single ordered migration registry is applied identically across dialects.

**Rationale**: A fresh PostgreSQL database has none of the historical schema; the baseline brings it to parity with a v12 SQLite database without re-running SQLite-only DDL.

#### Scenario: Fresh PostgreSQL database reaches schema parity
- **WHEN** the gateway starts against a fresh PostgreSQL database with no `schema_migrations` table
- **THEN** the gateway SHALL apply the baseline migration
- **AND** the database SHALL contain every table required by the persistence requirements
- **AND** `schema_migrations` SHALL record the baseline version

#### Scenario: Existing SQLite database skips the baseline
- **WHEN** the gateway starts against an existing SQLite database already at a version at or above the baseline's version
- **THEN** the baseline migration SHALL apply as a no-op
- **AND** the existing schema SHALL be unchanged
