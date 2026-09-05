## 1. Schema Migration

- [ ] 1.1 Create `src/db/migrations/012-workspace-persistence.ts` exporting `migration012WorkspacePersistence` (`{ version: 12, name, up }`) that `CREATE TABLE`s `workspaces`, `workspace_model_configs`, `workspace_tokens`, `workspace_members`, `workspace_usage_records` with the column sets in spec "Workspace tables SHALL mirror the in-memory entity shapes"; the `up` function MUST NOT issue `BEGIN TRANSACTION`/`COMMIT` (the runner wraps it) — verify by reading `src/db/migrations/index.ts:runMigrations`
- [ ] 1.2 Create indexes in the same migration: unique `workspace_tokens(token_hash)`, unique `workspace_members(workspace_id, user_id)` (or rely on the composite PRIMARY KEY), `workspace_usage_records(workspace_id, timestamp)`; enable foreign keys are already on (WAL + FK in `src/db/index.ts`)
- [ ] 1.3 Register the migration in `src/db/migrations/all.ts`: add `import { migration012WorkspacePersistence } from "./012-workspace-persistence.js";` and append it to `allMigrations` after `migration011GatewayConfigResilience`
- [ ] 1.4 Verify a fresh DB migrates to version 012 and `schema_migrations` records 012; verify re-running is a no-op (version already 012)

## 2. DB-backed WorkspaceStorage implementation

- [ ] 2.1 In `src/workspace/storage.ts`, add `DbWorkspaceStorage implements WorkspaceStorage` with all 19 methods (`src/workspace/storage.ts:24`) returning the same concrete types as `InMemoryWorkspaceStorage`; use `getDatabase()` (`src/db/index.ts:76`) and prepared/parameterized queries only — no string-interpolated SQL
- [ ] 2.2 Implement `createWorkspace` to insert the workspace row, the owner member row (role `owner`), and the default model-config row (`allowedModels: []`, `aliases: {}`) inside `runInTransaction` (`src/db/ai-chat-repository.ts:10`); verify a partial failure rolls back all three
- [ ] 2.3 Implement `createToken` to persist `hashToken(tokenValue)` into `workspace_tokens.token_hash` (reuse `hashToken` at `storage.ts:93`, do NOT introduce a new hash); return `{ token: tokenValue, record }` with the raw token returned once and never stored
- [ ] 2.4 Implement `validateToken` to hash the input with `hashToken`, look up by `token_hash`, reject expired tokens (`expiresAt` in the past) and tokens whose workspace `status !== "active"` (match `storage.ts:248`), and update `last_used_at`; implement `revokeToken` to delete the row by `(workspace_id, id)`
- [ ] 2.5 Implement members (`addMember`, `listMembers`, `updateMemberRole`, `removeMember`, `getMemberRole`) against `workspace_members` keyed on `(workspace_id, user_id)`
- [ ] 2.6 Implement `recordUsage` to append a row with `timestamp = isoNow()`; implement `getUsageSummary`, `getUsageByModel`, `getDailyUsage` as `GROUP BY` aggregations over `workspace_id` match AND `timestamp` in `[periodStart, periodEnd]` inclusive (match `filterRecords` at `storage.ts:406`); `getDailyUsage` buckets by `timestamp` slice(0,10) and sorts date asc (match `storage.ts:386,403`); `getUsageByModel` sorts by requests desc (match `storage.ts:378`)
- [ ] 2.7 Implement `getModelConfig`/`setModelConfig` against `workspace_model_configs` (1:1 per workspace); serialize `allowedModels`/`aliases` as JSON TEXT
- [ ] 2.8 Verify JSON round-trip for `tags`, `allowedModels`, `aliases`, `scopes` preserves types across write/read

## 3. Redundant-require cleanup

- [ ] 3.1 Add `randomFillSync` to the existing top-level `import { randomUUID, createHash } from "node:crypto"` (`src/workspace/storage.ts:6`) and delete the inline `require("node:crypto")` in `randomBytes()` (`storage.ts:104`); `createTokenValue` must still produce `wks_`-prefixed 24-byte base64url tokens
- [ ] 3.2 Verify no `require("node:crypto")` remains anywhere in `src/workspace/storage.ts`

## 4. Configuration and wiring

- [ ] 4.1 Add a storage-backend selector to `WorkspaceConfig` (`src/config.ts:290`, today `{ enabled: boolean }`): a new key (e.g. `storageBackend: "memory" | "db"`) with a new env var (e.g. `WORKSPACE_STORAGE_BACKEND`, precedent `workspace_enabled` at `config.ts:84`), default `"memory"`; wire into the Zod schema and the loader
- [ ] 4.2 At the factory seam `src/app.ts:208`, select `DbWorkspaceStorage` when the selector is `"db"` (and `config.workspace.enabled` is true) and `InMemoryWorkspaceStorage` otherwise; verify `admin-workspaces.ts` (`src/routes/admin-workspaces.ts`) needs no change
- [ ] 4.3 Verify the default (selector unset) still constructs `InMemoryWorkspaceStorage` and persists nothing

## 5. Verification

- [ ] 5.1 Write tests for `DbWorkspaceStorage` covering: create workspace (atomic owner+config), token create/validate/revoke (hash-only persistence), member CRUD, usage record + summary/by-model/daily aggregations with inclusive period filtering
- [ ] 5.2 Write a restart-persistence test: record state, "restart" (re-construct `DbWorkspaceStorage`), verify state survives and a revoked token stays revoked
- [ ] 5.3 Run `pnpm test` and `pnpm run typecheck`; verify no regressions and that `InMemoryWorkspaceStorage` tests still pass unchanged
- [ ] 5.4 Run `openspec validate persist-workspace-state-to-db` and verify the change passes validation
