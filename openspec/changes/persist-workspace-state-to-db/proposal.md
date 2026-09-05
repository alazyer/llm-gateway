## Why

The workspace subsystem (`src/workspace/`) is the multi-tenant authorization layer for the gateway: it owns workspace-scoped RBAC (`src/workspace/rbac.ts`, 13 permissions × 4 roles — owner/admin/member/viewer), token issuance and revocation, model-config scoping, and per-workspace usage/cost accounting. Today the entire subsystem is backed by `InMemoryWorkspaceStorage` (`src/workspace/storage.ts:115`), which holds every workspace, model config, token, member, and usage record in process-memory `Map`s and arrays. A gateway restart loses all of it: members vanish, every issued token is resurrected (including revoked ones), and all usage/cost accounting resets to zero. Token revocation — the security-critical operation in this subsystem — is therefore not durable. The RBAC matrix itself is sound; only persistence is missing.

The subsystem is gated behind `workspace.enabled` (`src/config.ts:84`, env `workspace_enabled`, default `false`), so blast radius today is contained — but the feature can never be production-grade without persistence. There is no OpenSpec spec for workspace persistence today.

## What Changes

- Add a **DB-backed `WorkspaceStorage` implementation** (`DbWorkspaceStorage`) alongside `InMemoryWorkspaceStorage`. Both satisfy the unchanged `WorkspaceStorage` interface (`src/workspace/storage.ts:24`), so the sole consumer surface `src/routes/admin-workspaces.ts` — which receives the storage instance via Fastify plugin options and never constructs it — is untouched.
- Add an **additive migration `012`** (`src/db/migrations/012-workspace-persistence.ts`, registered in `src/db/migrations/all.ts`) creating five new tables: `workspaces`, `workspace_model_configs`, `workspace_tokens`, `workspace_members`, `workspace_usage_records`. No existing table is altered or dropped; all workspace tables are new, so the migration is a no-op data-wise when `workspace.enabled` is `false` (the default) — it simply creates empty tables.
- Persist **tokens as hashes only** into `workspace_tokens.token_hash`, reusing the existing `hashToken` function (`src/workspace/storage.ts:93`, SHA-256 via `createHash("sha256")`). The raw token value is returned exactly once at creation (`createToken`), and is never stored. Revocation becomes durable: a revoked token stays revoked across restarts.
- Wrap **multi-step mutations** (e.g. create workspace + owner member + default model config; token create + dual index write) in the existing `runInTransaction` helper (`src/db/ai-chat-repository.ts:10`).
- Add a **storage-backend selector** config key. `WorkspaceConfig` today is only `{ enabled: boolean }` (`src/config.ts:290`); there is no persistence/selector key. The selector is a new key (default `"memory"`) so the default backend is unchanged and persistence is opt-in.
- Fold the **redundant `require("node:crypto")`** inside `randomBytes()` (`src/workspace/storage.ts:104`) into the existing top-level `import { randomUUID, createHash } from "node:crypto"` (`src/workspace/storage.ts:6`) by adding `randomFillSync` to that import and deleting the inline `require`. This is the ESM-interop cleanup the issue calls out; the top-level static crypto import is already present, so the fix is smaller than the issue implies — it is the inline `require` that is redundant, not a missing import.

## Capabilities

### New Capabilities
- `workspace-persistence`: Database-backed persistence of workspace state (workspaces, model configs, tokens, members, usage records) that survives gateway restarts, preserving the `WorkspaceStorage` interface contract and the RBAC model unchanged.

### Modified Capabilities
<!-- No existing capability requirements change. The DB-backed storage is additive and does not alter the workspace/RBAC contract or the admin-workspaces HTTP surface. The canonical workspace/RBAC spec is outstanding (tracked by COM-546 improvement #4) and is out of scope here. -->

## Impact

- **Persistence** (`src/db/migrations/012-workspace-persistence.ts`, `src/db/migrations/all.ts`): new additive migration; next migration number is `012` (existing registry `allMigrations` runs `001`–`011`). The migration runner (`src/db/migrations/index.ts:runMigrations`) already wraps each migration in its own `BEGIN TRANSACTION`, so the migration's `up` MUST NOT begin/commit its own transaction.
- **Workspace storage** (`src/workspace/storage.ts`): new `DbWorkspaceStorage` class implementing all 19 methods of `WorkspaceStorage` (`src/workspace/storage.ts:24`) against SQLite via the existing `getDatabase()` (`src/db/index.ts:76`) singleton and parameterized queries; plus the inline `require("node:crypto")` cleanup at `storage.ts:104`.
- **Configuration** (`src/config.ts`): new storage-backend selector key on `WorkspaceConfig` (`src/config.ts:290`) with a new env var; default `"memory"` keeps the current behavior.
- **App wiring** (`src/app.ts:208`): the storage factory seam where `new InMemoryWorkspaceStorage()` is constructed today; selects `DbWorkspaceStorage` vs `InMemoryWorkspaceStorage` from the new config key, gated by `config.workspace.enabled`. `admin-workspaces.ts` is unchanged.
- **Security**: token revocation is now durable (a strict improvement — revoked tokens no longer resurrect on restart). DB-file compromise yields only token hashes, not usable tokens.
- **Non-goal**: the broader canonical workspace/RBAC spec (COM-546 #4) and any change to the RBAC permission matrix, the `WorkspaceStorage` interface signatures, or the admin-workspaces HTTP surface are explicitly out of scope.
