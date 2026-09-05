## Purpose
Define database-backed persistence for workspace state — workspaces, model configs, tokens, members, and usage records — so that all workspace state survives gateway restarts, token revocation is durable, and usage/cost accounting is not lost. The `WorkspaceStorage` interface contract (`src/workspace/storage.ts:24`) and the RBAC model (`src/workspace/rbac.ts`) are unchanged; this capability adds a DB-backed implementation alongside the existing in-memory one.

## ADDED Requirements

### Requirement: A DB-backed storage implementation SHALL satisfy the existing WorkspaceStorage interface
The gateway SHALL provide a `DbWorkspaceStorage` class (in `src/workspace/storage.ts`) that implements every method of the `WorkspaceStorage` interface (`src/workspace/storage.ts:24`) with identical signatures and return types, so that `src/routes/admin-workspaces.ts` — which receives `{ storage: WorkspaceStorage; enabled: boolean }` via Fastify plugin options and never constructs the storage — operates unchanged against either the in-memory or the DB-backed implementation.

The implementation SHALL be synchronous (not `Promise`-returning) to match the in-memory implementation's return types and the synchronous `node:sqlite` `DatabaseSync` access pattern (`src/db/index.ts:76`).

#### Scenario: DB-backed storage implements all interface methods
- **WHEN** the gateway selects the DB-backed storage backend
- **THEN** `DbWorkspaceStorage` SHALL implement all 19 methods of `WorkspaceStorage`: `createWorkspace`, `getWorkspace`, `listWorkspaces`, `updateWorkspace`, `deleteWorkspace`, `getModelConfig`, `setModelConfig`, `createToken`, `listTokens`, `validateToken`, `revokeToken`, `addMember`, `listMembers`, `updateMemberRole`, `removeMember`, `getMemberRole`, `recordUsage`, `getUsageSummary`, `getUsageByModel`, `getDailyUsage`
- **AND** each method SHALL return the same concrete object type (`Workspace`, `WorkspaceMember`, `WorkspaceToken`, etc.) the in-memory implementation returns

#### Scenario: Admin workspaces consumer is unchanged
- **WHEN** `DbWorkspaceStorage` is wired in place of `InMemoryWorkspaceStorage`
- **THEN** `src/routes/admin-workspaces.ts` SHALL require no source change
- **AND** all workspace admin HTTP routes SHALL behave identically for a given data state

### Requirement: An additive migration SHALL create workspace tables with no destructive changes
The gateway SHALL add migration `012` (`src/db/migrations/012-workspace-persistence.ts`) registered after `migration011GatewayConfigResilience` in the `allMigrations` array (`src/db/migrations/all.ts`). The migration SHALL create five new tables — `workspaces`, `workspace_model_configs`, `workspace_tokens`, `workspace_members`, `workspace_usage_records` — and SHALL NOT alter or drop any existing table. Because every workspace table is new, the migration SHALL be data-neutral when `workspace.enabled` is `false` (the default): it creates empty tables and persists no workspace data.

The migration `up` function SHALL NOT begin or commit its own transaction, because the migration runner (`src/db/migrations/index.ts:runMigrations`) already wraps each migration in `BEGIN TRANSACTION` / `COMMIT`.

#### Scenario: Migration registers as number 012
- **WHEN** the gateway runs pending migrations on a database at version 011
- **THEN** migration `012` SHALL be applied, advancing `schema_migrations` to 012
- **AND** the migration SHALL be imported and appended in `src/db/migrations/all.ts`

#### Scenario: Migration is idempotent and transaction-safe
- **WHEN** the migration runner applies migration 012
- **THEN** the runner SHALL wrap it in its own transaction
- **AND** the migration `up` SHALL NOT issue `BEGIN TRANSACTION` or `COMMIT` itself
- **AND** if the migration fails partway, the runner SHALL roll back and the database SHALL remain at version 011

#### Scenario: No destructive change to existing tables
- **WHEN** migration 012 runs
- **THEN** no `ALTER TABLE` or `DROP TABLE` SHALL be issued against any pre-existing table
- **AND** the migration SHALL only `CREATE TABLE` / `CREATE INDEX`

### Requirement: Workspace tables SHALL mirror the in-memory entity shapes
The migration SHALL define columns matching the entity interfaces in `src/workspace/entity.ts`. The column sets SHALL be:

- `workspaces`: `id TEXT PRIMARY KEY`, `name TEXT NOT NULL`, `display_name TEXT NOT NULL`, `owner_id TEXT NOT NULL`, `status TEXT NOT NULL` (values `active` | `suspended` | `deleted`), `tags TEXT NOT NULL` (JSON-serialized `Record<string,string>`), `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`.
- `workspace_model_configs`: `workspace_id TEXT PRIMARY KEY` (foreign key → `workspaces(id)`), `allowed_models TEXT NOT NULL` (JSON `string[]`), `aliases TEXT NOT NULL` (JSON `Record<string,string>`).
- `workspace_tokens`: `id TEXT PRIMARY KEY`, `workspace_id TEXT NOT NULL` (FK → `workspaces(id)`), `token_hash TEXT NOT NULL`, `name TEXT NOT NULL`, `scopes TEXT NOT NULL` (JSON `TokenScope[]`), `expires_at TEXT` (nullable), `created_at TEXT NOT NULL`, `last_used_at TEXT` (nullable).
- `workspace_members`: `workspace_id TEXT NOT NULL` (FK → `workspaces(id)`), `user_id TEXT NOT NULL`, `role TEXT NOT NULL` (values `owner` | `admin` | `member` | `viewer`), `added_at TEXT NOT NULL`, with `PRIMARY KEY (workspace_id, user_id)`.
- `workspace_usage_records`: `id INTEGER PRIMARY KEY AUTOINCREMENT`, `workspace_id TEXT NOT NULL` (FK → `workspaces(id)`), `model TEXT NOT NULL`, `route TEXT NOT NULL`, `prompt_tokens INTEGER NOT NULL`, `completion_tokens INTEGER NOT NULL`, `total_tokens INTEGER NOT NULL`, `estimated_cost_usd REAL NOT NULL`, `timestamp TEXT NOT NULL`.

#### Scenario: Workspace columns match the Workspace entity
- **WHEN** a workspace is persisted and re-read
- **THEN** every field of `Workspace` (`id`, `name`, `displayName`, `ownerId`, `status`, `tags`, `createdAt`, `updatedAt`) SHALL round-trip through the `workspaces` table
- **AND** `tags` SHALL be stored as JSON `TEXT` and deserialized back to `Record<string,string>`

#### Scenario: Token columns match the WorkspaceToken entity
- **WHEN** a token record is persisted and re-read
- **THEN** every field of `WorkspaceToken` (`id`, `workspaceId`, `tokenHash`, `name`, `scopes`, `expiresAt`, `createdAt`, `lastUsedAt`) SHALL round-trip through `workspace_tokens`
- **AND** `scopes` SHALL be stored as JSON `TEXT` and deserialized back to `TokenScope[]`

### Requirement: Indexes SHALL support the hot lookup and listing paths
The migration SHALL create indexes that back the storage's hot read paths: a unique index on `workspace_tokens(token_hash)` for `validateToken`; a unique index on `workspace_members(workspace_id, user_id)` (also enforced by the composite primary key) for `getMemberRole` / `updateMemberRole` / `removeMember`; and an index on `workspace_usage_records(workspace_id, timestamp)` for the usage summary/by-model/daily aggregations.

#### Scenario: Token validation is index-backed
- **WHEN** `validateToken(token)` computes `hashToken(token)` and looks up the record
- **THEN** the lookup SHALL use the `token_hash` unique index
- **AND** SHALL return `undefined` when no row matches the hash

#### Scenario: Member role lookup is index-backed
- **WHEN** `getMemberRole(workspaceId, userId)` is called
- **THEN** the lookup SHALL use the `(workspace_id, user_id)` unique key
- **AND** SHALL return `undefined` when no member row matches

### Requirement: Tokens SHALL be persisted as hashes only and never as raw values
The DB-backed storage SHALL persist `hashToken(token)` (`src/workspace/storage.ts:93`, SHA-256 via `createHash("sha256").update(token, "utf8").digest("hex")`) into `workspace_tokens.token_hash`. The raw token value SHALL be returned exactly once by `createToken` and SHALL NOT be persisted in any column of any table. The DB-backed store SHALL reuse the existing `hashToken` function unchanged — it SHALL NOT introduce a new or different hashing algorithm or a second hash function.

#### Scenario: createToken returns the raw token once and stores only the hash
- **WHEN** `createToken(input)` generates a token value via `createTokenValue()`
- **THEN** it SHALL return `{ token: tokenValue, record }` where `tokenValue` is the raw token
- **AND** it SHALL persist only `hashToken(tokenValue)` into `workspace_tokens.token_hash`
- **AND** no table SHALL contain a column holding the raw token value

#### Scenario: validateToken reuses hashToken
- **WHEN** `validateToken(token)` is called
- **THEN** it SHALL hash the input with the existing `hashToken` and look up `workspace_tokens.token_hash`
- **AND** the hashing algorithm SHALL be identical to the in-memory implementation

#### Scenario: DB file compromise yields no usable tokens
- **WHEN** the SQLite database file is read directly
- **THEN** only SHA-256 token hashes SHALL be present
- **AND** no raw token value SHALL be recoverable from the stored hashes

### Requirement: Token revocation SHALL be durable across restarts
Because tokens are persisted, `revokeToken(workspaceId, tokenId)` SHALL delete the token row from `workspace_tokens` (matching the in-memory behavior of removing the record from both `tokens` and `tokenById`). A token revoked before a restart SHALL remain revoked after the restart. Expired tokens (`expiresAt` in the past) and tokens whose workspace is not `active` SHALL be treated as invalid by `validateToken`, matching the in-memory semantics (`src/workspace/storage.ts:248`).

#### Scenario: Revoked token stays revoked after restart
- **WHEN** a token is revoked via `revokeToken` and the gateway restarts
- **THEN** `validateToken` SHALL return `undefined` for the revoked token after restart
- **AND** `listTokens(workspaceId)` SHALL NOT include the revoked token after restart

#### Scenario: Expired token is rejected
- **WHEN** `validateToken` is called with a token whose `expiresAt` is in the past
- **THEN** it SHALL return `undefined`
- **AND** the in-memory implementation deletes the expired record; the DB-backed implementation MAY delete the row or leave it (deletion is permitted but not required)

#### Scenario: Token for non-active workspace is rejected
- **WHEN** `validateToken` is called with a token whose workspace `status` is not `active`
- **THEN** it SHALL return `undefined`

### Requirement: Multi-step mutations SHALL be atomic via runInTransaction
Mutations that touch more than one table or more than one row SHALL be wrapped in the existing `runInTransaction` helper (`src/db/ai-chat-repository.ts:10`) so a failure rolls back all of them. At minimum, `createWorkspace` (which also creates the owner member and the default model config) SHALL be transactional. SQLite (`node:sqlite`) has no nested transactions, so `runInTransaction` SHALL NOT be nested inside another `runInTransaction`.

#### Scenario: createWorkspace is atomic with owner member and default config
- **WHEN** `createWorkspace(input)` is called
- **THEN** it SHALL insert the workspace row, the owner member row (role `owner`), and the default model-config row (`allowedModels: []`, `aliases: {}`) inside a single `runInTransaction`
- **AND** if any of the three inserts fails, none of them SHALL be persisted

#### Scenario: Token create is consistent across dual lookup paths
- **WHEN** `createToken` inserts a token
- **THEN** the row SHALL be insertable by both `id` and `token_hash` lookups
- **AND** `validateToken` (hash lookup) and `listTokens` (workspace listing) SHALL both find the same record

### Requirement: Usage recording and aggregation SHALL preserve the in-memory semantics
`recordUsage` SHALL append a row to `workspace_usage_records` with `timestamp = isoNow()` (matching the in-memory behavior at `src/workspace/storage.ts:339`). `getUsageSummary`, `getUsageByModel`, and `getDailyUsage` SHALL aggregate rows where `workspace_id` matches and `timestamp` is within `[periodStart, periodEnd]` inclusive (matching `filterRecords` at `src/workspace/storage.ts:406`), returning the same shapes (`UsageSummary`, `UsageByModel[]`, `DailyUsage[]` from `src/workspace/entity.ts`). `getDailyUsage` SHALL bucket by `YYYY-MM-DD` (the first 10 chars of `timestamp`).

#### Scenario: Usage survives restart
- **WHEN** usage is recorded, the gateway restarts, and `getUsageSummary` is called for the same period
- **THEN** the summary SHALL include the pre-restart records
- **AND** `totalRequests`, `totalTokens`, and `estimatedCostUsd` SHALL match the pre-restart totals

#### Scenario: Period filtering is inclusive
- **WHEN** `getUsageSummary(workspaceId, periodStart, periodEnd)` is called
- **THEN** it SHALL include records whose `timestamp` is `>= periodStart` and `<= periodEnd`
- **AND** the returned `periodStart` / `periodEnd` SHALL echo the requested bounds

#### Scenario: Daily usage buckets by date
- **WHEN** `getDailyUsage(workspaceId, periodStart, periodEnd)` is called
- **THEN** each record SHALL be bucketed by the first 10 characters of its `timestamp` (`YYYY-MM-DD`)
- **AND** the result SHALL be sorted by date ascending

### Requirement: A storage-backend config key SHALL select DB vs in-memory storage
The gateway SHALL add a storage-backend selector to `WorkspaceConfig` (`src/config.ts:290`, today only `{ enabled: boolean }`). The selector SHALL default to `"memory"` so the default backend is unchanged and persistence is opt-in. The selector SHALL be a new key (and a new env var); there is no existing `workspace.persistence` key to look up.

#### Scenario: Default backend is in-memory
- **WHEN** the backend selector is not configured
- **THEN** the gateway SHALL use `InMemoryWorkspaceStorage` (current behavior)
- **AND** no workspace state SHALL be persisted across restarts

#### Scenario: DB backend is opt-in
- **WHEN** the backend selector is set to `"db"`
- **THEN** the gateway SHALL construct `DbWorkspaceStorage` at the storage factory seam (`src/app.ts:208`)
- **AND** workspace state SHALL be persisted across restarts

#### Scenario: Backend selection is independent of enabled
- **WHEN** `workspace.enabled` is `false`
- **THEN** no workspace storage SHALL be constructed or used regardless of the backend selector
- **AND** the migration SHALL still create the (empty) workspace tables

### Requirement: The redundant inline crypto require SHALL be folded into the top-level import
The `require("node:crypto")` inside `randomBytes()` (`src/workspace/storage.ts:104`) SHALL be removed. `randomFillSync` SHALL be added to the existing top-level `import { randomUUID, createHash } from "node:crypto"` (`src/workspace/storage.ts:6`) and `randomBytes` SHALL use it, eliminating the redundant second crypto import. The token-value generation behavior (`createTokenValue`, `wks_`-prefixed base64url of 24 random bytes) SHALL be unchanged.

#### Scenario: No inline require remains
- **WHEN** the cleanup is applied
- **THEN** `src/workspace/storage.ts` SHALL contain no `require("node:crypto")` call
- **AND** the top-level `import` SHALL include `randomFillSync` alongside `randomUUID` and `createHash`
- **AND** `createTokenValue` SHALL still produce `wks_`-prefixed 24-byte base64url tokens

### Requirement: All DB access SHALL use parameterized queries
The DB-backed storage SHALL use parameterized (prepared) queries for all reads and writes — no string interpolation of values into SQL. This is mandatory for a security-critical subsystem that handles workspace-scoped authorization and token hashes.

#### Scenario: No SQL injection surface
- **WHEN** any `DbWorkspaceStorage` method executes a query with externally-influenced values (workspace names, token names, user ids)
- **THEN** all values SHALL be passed as bound parameters to a prepared statement
- **AND** no SQL string SHALL concatenate an untrusted value
