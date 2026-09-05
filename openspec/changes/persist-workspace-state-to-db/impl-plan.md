# Implementation Plan — Persist Workspace State to DB

> Stage 2 (Planner) artifact for [COM-574](mention://issue/01a0716c-2680-734f-8cc7-d08b5d0c7520). Planned
> against the Stage 1 (Architect) artifacts (`proposal.md`, `design.md`, `tasks.md`, `specs/workspace-persistence/spec.md`)
> on branch `agent/architect/com549-persist-workspace` at `4465822`, cut from `develop` @ `c0f7d83b`. All
> file:line references below were verified against the working tree on that branch.

This plan turns the Stage 1 spec into ordered, codeable steps for the Stage 3 Coder. It does **not** write
implementation code, spec artifacts, or verification — it sequences them. Every step lists its repo-relative files
and execution type so the coordinator can split sub-issues directly off this plan.

## Verified invariants the Coder must preserve

- **`WorkspaceStorage` interface is frozen** (`src/workspace/storage.ts:24`, 19 methods). `DbWorkspaceStorage`
  `implements WorkspaceStorage` with identical signatures and return types. The sole consumer,
  `src/routes/admin-workspaces.ts`, receives `{ storage: WorkspaceStorage; enabled: boolean }` via Fastify plugin
  options (`admin-workspaces.ts:13`) and never constructs storage — it is **untouched** by this change.
- **Synchronous only.** All methods return concrete objects (not `Promise`), matching `node:sqlite`'s
  synchronous `DatabaseSync` (`src/db/index.ts:76`). No method signature becomes async.
- **Migration runner owns the transaction.** `runMigrations` (`src/db/migrations/index.ts:44`) wraps each migration
  in `BEGIN TRANSACTION`/`COMMIT` and inserts the `schema_migrations` row. The `up` function MUST NOT issue its
  own `BEGIN`/`COMMIT` (SQLite has no nested transactions). Migrations run unconditionally at startup
  (`src/server.ts:9-10`: `openDatabase()` then `runMigrations(db, allMigrations)`), so the workspace tables are
  created even when `workspace.enabled` is `false` — matching the spec scenario "Backend selection is independent
  of enabled".
- **`hashToken` is reused unchanged** (`src/workspace/storage.ts:93`, SHA-256 hex). No new hash function. The DB
  store persists the same value the in-memory store keys on, into `workspace_tokens.token_hash`.
- **Parameterized queries only** — `db.prepare("... ?").get/run(...)` with bound params, never string-interpolated
  values. Pattern is `src/db/ai-chat-repository.ts` (`getAiChatSessionById`, `insertAiChatSession`).
- **tsconfig constraints** (`tsconfig.json`): `module: nodenext` + `verbatimModuleSyntax: true` ⇒ `.js` import
  extensions are required and type-only imports must use `import type`. `exactOptionalPropertyTypes: true` ⇒
  optional fields cannot be assigned `undefined` (use `?? null` for nullable DB columns). `noUncheckedIndexedAccess:
  true` ⇒ indexed/`as` row access needs null guards.

## Planner decisions (resolving the design's open calls)

1. **`runInTransaction` placement — REUSE in place, do NOT extract.** The design (D4) left this to the Planner.
   Rationale: extracting `src/db/transaction.ts` would touch an extra file and create a churn diff unrelated to
   persistence, and the helper is already generic (`work: (db) => void`). The workspace module importing
   `runInTransaction` from `./ai-chat-repository.js` is acceptable cross-module reuse, consistent with how
   `src/routes/ai-chat.ts:32` already imports it. **Decision: import from `src/db/ai-chat-repository.js`; do not
   extract.** If the Integrator prefers a shared module at integration time, that is a trivial follow-up.
2. **Config key names — `storageBackend: "memory" | "db"`, env `WORKSPACE_STORAGE_BACKEND`.** Matches the design's
   D7 precedent (`workspace_enabled` at `config.ts:84` is the env-name pattern; the Zod schema is snake_case, the
   `WorkspaceConfig` field is camelCase). Default `"memory"` keeps current behavior.
3. **`createWorkspace` transaction scope — workspace row + owner member + default model config.** Exactly the
   three inserts the spec scenario "createWorkspace is atomic" names. Single `runInTransaction` call; no nesting.
4. **`validateToken` write-back of `last_used_at`** happens inside the same lookup (single `UPDATE` by `id`),
   mirroring the in-memory mutation at `storage.ts:269-271`. Not wrapped in `runInTransaction` (single statement).
5. **Expired-token row handling — MAY delete, prefer delete.** The spec permits deletion or retention; the
   in-memory impl deletes (`storage.ts:257-259`). The DB impl deletes the row on expiry to keep behavior
   byte-identical and prevent unbounded growth of expired rows.
6. **`deleteWorkspace` stays a soft delete** (`status = "deleted"`, `storage.ts:194-199`) — no cascade hard-delete
   of members/tokens. Matches in-memory semantics exactly; the spec lists no destructive-on-delete requirement.

## Sequencing summary

`migration (012)` → `register migration` → `DbWorkspaceStorage` class body → `require→import` cleanup →
`config key` → `app.ts factory seam` → `tests`. The migration and storage class are the long poles; the cleanup,
config, and wiring are small dependent edits. Tests come last but are split so the restart-persistence test can be
written as soon as the storage class exists.

---

## Implementation steps

### Step 1 — Create migration 012 (table schemas + indexes)

**Files:** `src/db/migrations/012-workspace-persistence.ts` (new_file)
**Execution type:** new_file
**Depends on:** null
**Parallelizable:** false (foundational; everything depends on the tables existing)

Create `migration012WorkspacePersistence: Migration` (`{ version: 12, name: "workspace_persistence", up }`)
following the `011-gateway-config-resilience.ts` shape exactly. The `up(db: DatabaseSync)` body issues ONLY
`CREATE TABLE` / `CREATE INDEX` — no `BEGIN`/`COMMIT`, no `ALTER`/`DROP`. Column sets per spec
"Workspace tables SHALL mirror the in-memory entity shapes" (`specs/workspace-persistence/spec.md`), verified
against `src/workspace/entity.ts`:

- `workspaces`: `id TEXT PRIMARY KEY`, `name TEXT NOT NULL`, `display_name TEXT NOT NULL`, `owner_id TEXT NOT NULL`,
  `status TEXT NOT NULL` (`active`|`suspended`|`deleted`), `tags TEXT NOT NULL` (JSON `Record<string,string>`),
  `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`.
- `workspace_model_configs`: `workspace_id TEXT PRIMARY KEY` → `FOREIGN KEY (workspace_id) REFERENCES workspaces(id)`,
  `allowed_models TEXT NOT NULL` (JSON `string[]`), `aliases TEXT NOT NULL` (JSON `Record<string,string>`).
- `workspace_tokens`: `id TEXT PRIMARY KEY`, `workspace_id TEXT NOT NULL` (FK → `workspaces(id)`), `token_hash TEXT NOT NULL`,
  `name TEXT NOT NULL`, `scopes TEXT NOT NULL` (JSON `TokenScope[]`), `expires_at TEXT` (nullable),
  `created_at TEXT NOT NULL`, `last_used_at TEXT` (nullable).
- `workspace_members`: `workspace_id TEXT NOT NULL` (FK → `workspaces(id)`), `user_id TEXT NOT NULL`,
  `role TEXT NOT NULL` (`owner`|`admin`|`member`|`viewer`), `added_at TEXT NOT NULL`,
  `PRIMARY KEY (workspace_id, user_id)`.
- `workspace_usage_records`: `id INTEGER PRIMARY KEY AUTOINCREMENT`, `workspace_id TEXT NOT NULL` (FK → `workspaces(id)`),
  `model TEXT NOT NULL`, `route TEXT NOT NULL`, `prompt_tokens INTEGER NOT NULL`, `completion_tokens INTEGER NOT NULL`,
  `total_tokens INTEGER NOT NULL`, `estimated_cost_usd REAL NOT NULL`, `timestamp TEXT NOT NULL`.

Indexes (same `up`): `CREATE UNIQUE INDEX idx_workspace_tokens_token_hash ON workspace_tokens(token_hash)`; the
composite `PRIMARY KEY (workspace_id, user_id)` already backs member lookups (no separate index needed, but a
`CREATE INDEX idx_workspace_members_ws_user` is harmless and explicit per spec — Coder's call); `CREATE INDEX
idx_workspace_usage_records_ws_ts ON workspace_usage_records(workspace_id, timestamp)`. Foreign keys are already
enforced at runtime (`PRAGMA foreign_keys = ON` in `openDatabase`, `src/db/index.ts:52`).

### Step 2 — Register migration 012 in the registry

**Files:** `src/db/migrations/all.ts` (modify)
**Execution type:** modify
**Depends on:** ["1"]
**Parallelizable:** false

Add `import { migration012WorkspacePersistence } from "./012-workspace-persistence.js";` after the `011` import
(`all.ts:13`) and append `migration012WorkspacePersistence,` to `allMigrations` after `migration011GatewayConfigResilience`
(`all.ts:30`). `.js` extension is mandatory (nodenext).

### Step 3 — Add the `DbWorkspaceStorage` class (all 19 methods)

**Files:** `src/workspace/storage.ts` (modify)
**Execution type:** modify
**Depends on:** ["2"]  (tables must be registered before any DB-backed test can run; the class itself compiles
against `getDatabase()` but its tests need migration 012)
**Parallelizable:** false (the long pole; single cohesive class)

Add `export class DbWorkspaceStorage implements WorkspaceStorage` in `src/workspace/storage.ts`, after
`InMemoryWorkspaceStorage` (which stays). Use `getDatabase()` (`src/db/index.ts:76`) and prepared parameterized
queries only. Add private row-mapping helpers (`mapWorkspace`, `mapToken`, `mapMember`, `mapModelConfig`,
`mapUsageRow`) that `JSON.parse` the JSON columns (`tags`, `scopes`, `allowed_models`, `aliases`) — round-trip
MUST preserve type. Implementation breakdown:

- **Workspace CRUD** (`createWorkspace`, `getWorkspace`, `listWorkspaces`, `updateWorkspace`, `deleteWorkspace`):
  `createWorkspace` inserts workspace + owner member (`role: "owner"`) + default model config
  (`allowed_models: "[]"`, `aliases: "{}"`) inside ONE `runInTransaction` (`src/db/ai-chat-repository.ts:10`);
  generate `id = randomUUID()`, `now = isoNow()` (reuse existing helpers). `listWorkspaces` mirrors the in-memory
  sort (`createdAt` desc, `storage.ts:162`) and `offset`/`limit` slicing (`storage.ts:164-166`) via
  `ORDER BY created_at DESC LIMIT ? OFFSET ?` with an optional `WHERE status = ?`. `updateWorkspace` does a
  conditional `UPDATE` (only set provided fields) and returns the re-read row or `undefined`. `deleteWorkspace`
  soft-deletes (`status = "deleted"`, `updated_at = isoNow()`) and returns `true` only if a row existed.
- **Model config** (`getModelConfig`, `setModelConfig`): 1:1 per workspace. `setModelConfig` is an `INSERT ... ON
  CONFLICT(workspace_id) DO UPDATE` (upsert) serializing `allowedModels`/`aliases` to JSON; returns the passed
  config (matching in-memory `storage.ts:210-213`).
- **Tokens** (`createToken`, `listTokens`, `validateToken`, `revokeToken`): `createToken` reuses `createTokenValue()`
  + `hashToken()` unchanged, persists `token_hash` (raw token never stored), returns `{ token: tokenValue, record }`
  (`storage.ts:217-236`). `listTokens` selects by `workspace_id` `ORDER BY created_at DESC`. `validateToken`:
  hash input → lookup by `token_hash` unique index → reject if not found / expired (`expires_at` in past,
  `storage.ts:256`) / workspace `status !== "active"` (`storage.ts:264`) → else `UPDATE last_used_at` and return
  the mapped record; expired rows are deleted (decision 5). `revokeToken` deletes the row by
  `(workspace_id, id)` and returns `true` only if the row existed and belonged to that workspace (`storage.ts:276-285`).
- **Members** (`addMember`, `listMembers`, `updateMemberRole`, `removeMember`, `getMemberRole`): keyed on the
  composite `(workspace_id, user_id)`. `addMember` is an `INSERT` (the PK enforces uniqueness — duplicate add
  throws, matching the in-memory `Map.set` overwrite semantics is NOT desired; Coder: keep `INSERT` and let the
  PK constraint reject duplicates, or use `ON CONFLICT DO UPDATE` to match `Map.set` overwrite — **see open
  question**). `getMemberRole` returns `role | undefined` via the composite key.
- **Usage** (`recordUsage`, `getUsageSummary`, `getUsageByModel`, `getDailyUsage`): `recordUsage` appends a row
  with `timestamp = isoNow()` (`storage.ts:339`). The three aggregations use `WHERE workspace_id = ? AND timestamp
  >= ? AND timestamp <= ?` (inclusive, `filterRecords` at `storage.ts:406-412`), `GROUP BY` model or by
  `substr(timestamp, 1, 10)` (YYYY-MM-DD, `storage.ts:386`), with sort orders `getUsageByModel` by `requests DESC`
  (`storage.ts:378`) and `getDailyUsage` by `date ASC` (`storage.ts:403`). `getUsageSummary` returns
  `totalRequests = COUNT(*)` and the summed totals, echoing `periodStart`/`periodEnd`.

Reuse the existing module-level `hashToken`, `createTokenValue`, `randomBytes`, `isoNow` helpers — they are
private to the module, not duplicated.

### Step 4 — Fold the redundant `require("node:crypto")` into the top-level import

**Files:** `src/workspace/storage.ts` (modify)
**Execution type:** modify
**Depends on:** ["3"]  (logically independent, but lives in the same file as Step 3 — sequence to avoid merge
conflict; if a separate Coder owns it, it can be done in the same file in the same step)
**Parallelizable:** false

Per design D8: add `randomFillSync` to the existing top-level `import { randomUUID, createHash } from "node:crypto"`
(`storage.ts:6`) → `import { randomUUID, createHash, randomFillSync } from "node:crypto"`. Delete the inline
`const { randomFillSync } = require("node:crypto");` inside `randomBytes()` (`storage.ts:104`). `randomBytes` then
calls the top-level `randomFillSync` directly. `createTokenValue` behavior (`wks_`-prefixed 24-byte base64url) is
unchanged. Verify no `require("node:crypto")` remains anywhere in the file.

> Note: Steps 3 and 4 both edit `src/workspace/storage.ts`. They SHOULD be assigned to the same Coder sub-issue
> (or executed back-to-back) to avoid a text conflict. The Coder may land them in a single commit.

### Step 5 — Add the `storageBackend` config key

**Files:** `src/config.ts` (modify)
**Execution type:** modify
**Depends on:** null  (independent of the migration/storage; config-only)
**Parallelizable:** true  (can run concurrently with Steps 1-4 since it touches a different file)

Add `workspace_storage_backend: z.enum(["memory", "db"]).default("memory")` to the Zod schema alongside
`workspace_enabled` (`config.ts:84`). Extend `WorkspaceConfig` (`config.ts:290`) to
`{ enabled: boolean; storageBackend: "memory" | "db" }`. Populate it in the loader
(`config.ts:576-577`: `storageBackend: parsed.workspace_storage_backend`). Update the static default object
(`config.ts:659`: `workspace: { enabled: false }` → add `storageBackend: "memory"`) so the default keeps current
behavior. `exactOptionalPropertyTypes` is on — the field is required, not optional.

### Step 6 — Wire the storage factory seam in `app.ts`

**Files:** `src/app.ts` (modify)
**Execution type:** modify
**Depends on:** ["3", "5"]  (needs the `DbWorkspaceStorage` class and the `storageBackend` field)
**Parallelizable:** false

At the factory seam `src/app.ts:208` (`const workspaceStorage = new InMemoryWorkspaceStorage();`), select the
backend from the new config key:

```ts
const workspaceStorage =
  config.workspace.enabled && config.workspace.storageBackend === "db"
    ? new DbWorkspaceStorage()
    : new InMemoryWorkspaceStorage();
```

Import `DbWorkspaceStorage` alongside `InMemoryWorkspaceStorage` (`app.ts:22`). The seam is already gated by
`config.workspace.enabled` at the registration sites (`app.ts:284`, `523`), so when workspace is disabled no
storage of either kind is used — but the migration still created the empty tables (Step 1 runs at `server.ts:10`
unconditionally). `admin-workspaces.ts` is unchanged.

### Step 7 — Tests: `DbWorkspaceStorage` unit + aggregation semantics

**Files:** `tests/workspace-db.test.ts` (new_file)
**Execution type:** new_file
**Depends on:** ["3", "2"]  (needs the class + migration registered)
**Parallelizable:** true  (independent of Steps 5-6; can be written as soon as the storage class compiles)

New test file mirroring the in-memory tests in `tests/workspace.test.ts` but against `DbWorkspaceStorage`, using
the DB isolation pattern from `tests/ai-chat-lifecycle.test.ts:100-107`: in `beforeEach`,
`closeDatabase()` → `openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") })` → `runMigrations(db,
allMigrations)`; in `afterEach`, `closeDatabase()` + `rmSync(tempDir, { recursive: true, force: true })`. Cover:
workspace CRUD; `createWorkspace` atomicity (owner member + default config present after create; verify a partial
failure rolls back — e.g. induce a duplicate-PK on the member insert and assert no workspace row survives);
token create/validate/revoke with hash-only persistence (assert no raw token column holds the cleartext value);
expired-token rejection and row deletion; non-active-workspace token rejection; member CRUD; usage record +
`getUsageSummary`/`getUsageByModel`/`getDailyUsage` with inclusive period filtering and the exact sort orders.

### Step 8 — Tests: restart-persistence (revoked token stays revoked, usage survives)

**Files:** `tests/workspace-db-persistence.test.ts` (new_file)
**Execution type:** new_file
**Depends on:** ["7"]  (builds on the patterns established in Step 7)
**Parallelizable:** false (pairs with Step 7's file)

Simulate "restart" per `tests/copilot-proxy-registry-persistence.test.ts:113-120`: create workspace + token +
usage records against storage instance A; `closeDatabase()`; re-`openDatabase` at the SAME `GATEWAY_DB_PATH` and
construct a new `DbWorkspaceStorage` (instance B — the singleton is fresh but the file persists). Assert: the
workspace survives, `listTokens` includes the live token, usage aggregations match the pre-restart totals
(`totalRequests`, `totalTokens`, `estimatedCostUsd`). Then revoke the token via instance A, "restart", and assert
`validateToken` returns `undefined` after restart (durable revocation) and `listTokens` excludes it.

### Step 9 — Verify, typecheck, openspec validate

**Files:** none (verification only — run commands)
**Execution type:** modify  (no file edits; this is a gate, not a deliverable file)
**Depends on:** ["6", "7", "8"]
**Parallelizable:** false

Run `pnpm run typecheck` (`tsc -p tsconfig.json --noEmit`) and `pnpm test` (`vitest run`). Confirm: no type
errors (watch `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess` violations in the row mappers); the
existing `tests/workspace.test.ts` (in-memory) still passes unchanged; the new `workspace-db*.test.ts` files pass.
Add a migration-registration assertion to `tests/db/migrations.test.ts` if that suite asserts the
`allMigrations.length` / max version (verify by reading the file — do not assume). Run
`openspec validate persist-workspace-state-to-db` and confirm the change passes. (Verification is Stage 4's
formal job; this step is the Coder's self-check before hand-off.)

---

## Transaction boundaries (called out per the issue)

- **`createWorkspace`** — workspace row + owner member + default model config in ONE `runInTransaction`
  (`src/db/ai-chat-repository.ts:10`). If any of the three inserts fails, none persist. (Step 3.)
- **`createToken`** — single-row insert into `workspace_tokens`; both `id` (PK) and `token_hash` (unique index)
  back lookups. Not wrapped in `runInTransaction` (single statement); the spec's "dual lookup path" consistency
  is guaranteed by the two indexes on the same row. (Step 3.)
- **`revokeToken`** — single `DELETE` by `(workspace_id, id)`; no transaction needed (single statement). (Step 3.)
- **`validateToken`** — `SELECT` + conditional `UPDATE last_used_at` (or `DELETE` on expiry); single statements,
  no `runInTransaction`. (Step 3.)
- **No nesting** — none of the above calls `runInTransaction` from inside another `runInTransaction` (SQLite
  constraint, spec "Multi-step mutations SHALL be atomic").

## require→import cleanup (called out per the issue)

Folded into Step 4. The top-level static crypto import already exists (`storage.ts:6`); the inline
`require("node:crypto")` at `storage.ts:104` is redundant. Fix = add `randomFillSync` to the top-level import,
delete the inline `require`. `createTokenValue` output unchanged.

## Commit / branch

Commit to the existing branch `agent/architect/com549-persist-workspace` (the Stage 1 branch — the Planner
artifact joins the Stage 1 artifacts in the same change folder). **No remote push.** The Integrator renumbers
migration `012` if a sibling COM-546 improvement also claims it.

## Files in scope

- `src/db/migrations/012-workspace-persistence.ts` (new)
- `src/db/migrations/all.ts` (modify — register 012)
- `src/workspace/storage.ts` (modify — add `DbWorkspaceStorage`, fold `require`→`import`)
- `src/config.ts` (modify — `storageBackend` key + Zod + loader + default)
- `src/app.ts` (modify — factory seam at `:208`)
- `tests/workspace-db.test.ts` (new)
- `tests/workspace-db-persistence.test.ts` (new)
- `tests/db/migrations.test.ts` (modify — only IF it asserts migration count/version)
- `openspec/changes/persist-workspace-state-to-db/impl-plan.md` (this file — Planner deliverable)

Out of scope (explicitly unchanged): `src/routes/admin-workspaces.ts`, `src/workspace/rbac.ts`,
`src/workspace/entity.ts`, `src/workspace/context.ts`, `src/workspace/auth.ts`, `src/workspace/usage.ts`, and the
in-memory `InMemoryWorkspaceStorage` class (retained as the default backend).

## Key trade-offs

- **Synchronous SQLite on the request path.** `recordUsage` runs per request and is the hot spot. Staying
  synchronous is required by the non-`Promise` interface; WAL mode (`src/db/index.ts:49`) keeps it acceptable for
  gateway throughput. Batching is a Coder/Integrator decision, not a spec requirement.
- **Cross-module import of `runInTransaction`** couples the workspace module to `ai-chat-repository`. Chosen over
  extracting `src/db/transaction.ts` to minimize churn (decision 1). Trivially reversible at integration.
- **Migration number `012`** may collide with a sibling improvement; the Integrator renumbers at integration.
  Pinned to `012` as the next number on `develop` today.
- **Opt-in backend (default `"memory"`).** Persistence is a runtime behavior change (revoked tokens no longer
  resurrect). Operators get it only when they set `WORKSPACE_STORAGE_BACKEND=db`; the default is unchanged.
- **`addMember` duplicate semantics** — see open question (in-memory `Map.set` overwrites; a DB `INSERT` rejects).
  Decision deferred to the Coder/Architect; either is spec-compliant.

## Open questions

1. **`addMember` on a pre-existing `(workspace_id, user_id)` pair:** the in-memory impl silently overwrites via
   `Map.set` (`storage.ts:302`). A DB `INSERT` against the composite PK will throw on a duplicate. Options: (a)
   `INSERT ... ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = excluded.role` to match the overwrite
   semantics, or (b) plain `INSERT` and let duplicates throw (stricter). The spec does not mandate either. **Recommend
   (a)** to preserve in-memory parity; the Coder should confirm with the Orchestrator/Architect if parity is the goal.
2. **`tests/db/migrations.test.ts` count assertion:** if that suite asserts `allMigrations.length` or the max
   version, Step 2 forces a corresponding test update (listed conditionally in scope). The Coder must read the
   file first; if no such assertion exists, no edit is needed.
3. **JSON column nullability:** all JSON columns are `NOT NULL` (entities guarantee non-null `tags`/`scopes`/
   `allowedModels`/`aliases`). The Coder should `JSON.stringify` defensively (never write `null` into a NOT NULL
   JSON column) — the row mapper `JSON.parse`s unconditionally. Confirm `setModelConfig` always receives a
   fully-populated `WorkspaceModelConfig` (it does, per `admin-workspaces.ts` schema validation).
