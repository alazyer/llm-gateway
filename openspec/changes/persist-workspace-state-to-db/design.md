## Context

`InMemoryWorkspaceStorage` (`src/workspace/storage.ts:115`) implements the `WorkspaceStorage` interface (`src/workspace/storage.ts:24`) using in-memory `Map`s and an array: `workspaces`, `modelConfigs`, `tokens` (tokenHash → record), `tokenById` (id → record), `members` (`"wsId:userId"` → member), and `usageRecords` (array). Every gateway restart loses all of it; revoked tokens resurrect; usage accounting resets. The fix is to add a DB-backed implementation that satisfies the same interface, leaving the consumer (`src/routes/admin-workspaces.ts`) and the RBAC model untouched.

This design is authored against the real source on `develop` @ `c0f7d83b`. All identifiers below are pinned to file:line and verified against the working tree.

## Goals

- Persistence of all workspace state across restarts.
- Durable token revocation (security improvement).
- Zero change to the `WorkspaceStorage` interface signatures, the RBAC matrix, or the admin-workspaces HTTP surface.
- Additive, non-destructive migration.
- Opt-in backend (default unchanged).

## Non-Goals

- The canonical workspace/RBAC spec (COM-546 #4) — out of scope; this change lands only the persistence delta.
- Any change to the RBAC permission/role matrix (`src/workspace/rbac.ts`).
- Any change to `src/routes/admin-workspaces.ts`.
- Replacing `InMemoryWorkspaceStorage` — it is retained alongside the DB-backed implementation and remains the default.

## Decisions

### D1 — DB-backed storage alongside in-memory (not replacing)

`DbWorkspaceStorage` is added to `src/workspace/storage.ts`, both classes satisfy `WorkspaceStorage`. The backend is selected at a single seam (`src/app.ts:208`), so `admin-workspaces.ts` — which receives the instance via Fastify plugin options and never constructs it — is untouched. Retaining the in-memory implementation preserves the default and keeps a testable, no-DB path.

### D2 — Reuse `hashToken`, do not introduce a new hash

`hashToken` (`src/workspace/storage.ts:93`) already produces SHA-256 hex of the token. The in-memory store keys on it (`tokens = new Map<string, WorkspaceToken>()` at `storage.ts:118`, comment "tokenHash → record"). The DB store persists the same value into `workspace_tokens.token_hash`. No new hash function, no algorithm change — the raw token is returned once at creation (`createToken` at `storage.ts:217`) and never stored. This keeps in-memory and DB stores cryptographically consistent.

### D3 — Migration 012, additive, transaction-handled by the runner

The registry is `allMigrations: Migration[]` in `src/db/migrations/all.ts`, currently `001`–`011`. Next is **012**, registered by importing `migration012WorkspacePersistence` from `./012-workspace-persistence.js` and appending it. The `Migration` interface (`src/db/migrations/index.ts:9`) is `{ version: number; name: string; up: (db: DatabaseSync) => void }`. The runner (`runMigrations`, `src/db/migrations/index.ts:44`) wraps each migration in `BEGIN TRANSACTION`/`COMMIT` and inserts a `schema_migrations` row on success — so the migration's `up` MUST NOT begin/commit its own transaction (SQLite has no nested transactions). All tables are new, so the migration is data-neutral when `workspace.enabled` is `false`.

### D4 — `runInTransaction` is reused from `src/db/ai-chat-repository.ts:10`

The helper already exists:

```ts
export function runInTransaction(work: (db: ReturnType<typeof getDatabase>) => void): void {
  const db = getDatabase();
  db.exec("BEGIN TRANSACTION");
  try { work(db); db.exec("COMMIT"); }
  catch (error) { try { db.exec("ROLLBACK"); } catch { /* ignore */ } throw error; }
}
```

`createWorkspace` (workspace row + owner member + default model config) and any other multi-row mutation reuse it. **Planner decision (non-blocking):** the helper currently lives in the ai-chat repository module; the Planner should decide whether to reuse it from there or extract a shared `src/db/transaction.ts`. Either way the helper is real, not invented. It MUST NOT be nested (documented SQLite constraint).

### D5 — Entity → column mapping (pinned from `src/workspace/entity.ts`)

| Entity | Table | Key | Notes |
|---|---|---|---|
| `Workspace` | `workspaces` | `id` | `tags` → JSON TEXT; `status` ∈ active/suspended/deleted |
| `WorkspaceModelConfig` | `workspace_model_configs` | `workspace_id` (FK) | 1:1 with workspace; `allowedModels`, `aliases` → JSON TEXT |
| `WorkspaceToken` | `workspace_tokens` | `id`; unique `token_hash` | `scopes` → JSON TEXT; `expiresAt`/`lastUsedAt` nullable |
| `WorkspaceMember` | `workspace_members` | `(workspace_id, user_id)` composite | `role` ∈ owner/admin/member/viewer |
| `UsageRecord` | `workspace_usage_records` | `id` autoincrement | array in-memory → append-only table; `timestamp` set by `recordUsage` |

JSON columns (`tags`, `aliases`, `allowedModels`, `scopes`) are serialized with `JSON.stringify` on write and `JSON.parse` on read; the round-trip MUST preserve type. Indexes: `workspace_tokens(token_hash)` unique — backs `validateToken`; `workspace_members(workspace_id, user_id)` unique (also the PK) — backs `getMemberRole`/`updateMemberRole`/`removeMember`; `workspace_usage_records(workspace_id, timestamp)` — backs the three usage aggregations.

### D6 — Usage aggregation semantics preserved

`filterRecords` (`storage.ts:406`) selects `workspace_id` match AND `timestamp >= periodStart AND timestamp <= periodEnd` (inclusive). `getUsageSummary`, `getUsageByModel`, `getDailyUsage` map directly to SQL `GROUP BY` aggregations that return the same `UsageSummary`/`UsageByModel`/`DailyUsage` shapes. `getDailyUsage` buckets by `timestamp.slice(0,10)` (YYYY-MM-DD), same as the in-memory `date = r.timestamp.slice(0, 10)` at `storage.ts:386`. Sort orders preserved: summary none/by-model by requests desc (`storage.ts:378`), daily by date asc (`storage.ts:403`).

### D7 — New config key for backend selection (not a lookup)

`WorkspaceConfig` (`src/config.ts:290`) is `{ enabled: boolean }` today; there is no `workspace.persistence` key. The selector is a new key, e.g. `storageBackend: "memory" | "db"` with env `WORKSPACE_STORAGE_BACKEND` (default `"memory"`). The Planner/Coder finalizes the exact key/enum names against `src/config.ts` Zod schema conventions (`workspace_enabled` at `config.ts:84` is the precedent for the env name), but it is a new key, not a read of an existing one. The factory seam is `src/app.ts:208` (`const workspaceStorage = new InMemoryWorkspaceStorage();`), consumed at `app.ts:286`/`290`/`295`/`525` gated by `config.workspace.enabled`.

### D8 — Redundant-`require` cleanup is smaller than the issue implies

The issue framed the `require("node:crypto")` at `storage.ts:104` as needing conversion to a top-level import. The top-level static import already exists (`import { randomUUID, createHash } from "node:crypto"` at `storage.ts:6`). The `require` inside `randomBytes()` (`storage.ts:104`) is a **redundant second** crypto import. The fix: add `randomFillSync` to the existing top-level import and delete the inline `require`. `createTokenValue` behavior (24 random bytes, `wks_` prefix, base64url) is unchanged.

## Codebase-verification note

All file:line references were read from `develop` @ `c0f7d83b` in the local clone: `src/workspace/storage.ts`, `src/workspace/entity.ts`, `src/db/migrations/all.ts`, `src/db/migrations/index.ts`, `src/db/ai-chat-repository.ts`, `src/db/index.ts`, `src/config.ts`, and `src/app.ts`. The prior run's "source not reachable" open_question is resolved — the source is present on `develop` in this clone.

## Risks & Trade-offs

- **`node:sqlite` `DatabaseSync` is synchronous.** The `recordUsage` append path runs per request; it is the hot spot to watch. Batching is an implementation decision for the Coder, not a spec requirement. Trade-off: staying synchronous to match the interface's non-`Promise` return types is required; synchronous SQLite on WAL is acceptable for the gateway's throughput.
- **Migration-number collision.** Sibling COM-546 improvements may also add migrations. The next number on `develop` is `012`; the Integrator renumbers at integration time if two changes both claim `012`. The spec pins `012` as the number on `develop` today.
- **Token revocation is a runtime behavior change when persistence is on.** Revoked tokens no longer resurrect on restart — strictly an improvement, but a behavior change the operator should expect once `storageBackend: "db"` is set.
- **`runInTransaction` placement.** Reusing it from `src/db/ai-chat-repository.ts` couples the workspace module to the ai-chat module; extracting `src/db/transaction.ts` avoids that coupling but touches an extra file. Planner's call; the spec only requires the helper be reused, not invented.
