# workspace-rbac Specification Delta

## Purpose
Author the foundational workspace + RBAC canonical capability spec, describing the in-memory multi-tenant subsystem as implemented today in `src/workspace/*` and `src/routes/admin-workspaces.ts`. This is the non-duplication boundary for the `persist-workspace-state-to-db` change (improvement #2), which will delta the storage requirement from in-memory to persistent.

## ADDED Requirements

### Requirement: Workspaces SHALL be first-class tenant entities with a status lifecycle

A workspace SHALL have an id, name, display name, owner id, status (`active` | `suspended` | `deleted`), tags, and timestamps. Workspaces SHALL be created, listed, updated, and deleted through `WorkspaceStorage`. A workspace that is not `active` SHALL be treated as ineligible to serve requests.

#### Scenario: Workspace is created and retrieved
- **WHEN** a workspace is created via `createWorkspace({ name, displayName, ownerId, tags? })`
- **THEN** storage SHALL return a `Workspace` with status `active`, generated id, and ISO timestamps
- **AND** SHALL automatically add the owner as a member with the `owner` role and create a default model config (empty `allowedModels`, empty `aliases`)
- **AND** `getWorkspace(id)` SHALL return that workspace

#### Scenario: Non-active workspace is rejected on the request path
- **WHEN** a request carries a workspace token whose workspace has status `suspended` or `deleted`
- **THEN** the workspace auth hook SHALL reject the request with HTTP 401

### Requirement: Workspace model configuration SHALL allow per-tenant model allow-lists and aliases

Each workspace MAY have a `WorkspaceModelConfig` (`allowedModels: string[]`, `aliases: Record<string, string>`). An empty `allowedModels` SHALL mean all global models are allowed; a non-empty list SHALL restrict to those models.

#### Scenario: Model config restricts allowed models
- **WHEN** a workspace has `allowedModels: ["glm-5.1"]`
- **THEN** requests authenticated with that workspace's token SHALL only resolve to `glm-5.1`

#### Scenario: Empty allowedModels allows all global models
- **WHEN** a workspace has `allowedModels: []`
- **THEN** the workspace SHALL be permitted to use any globally configured model

### Requirement: Workspace tokens SHALL be `wks_`-prefixed, SHA-256-hashed at rest, and scope-bounded

A workspace token SHALL be generated as `wks_` + 24 base64url random bytes. The storage SHALL store only the SHA-256 hex hash, never the raw token; `validateToken(rawToken)` SHALL hash the presented token and look up the record. A token SHALL carry one or more `TokenScope` values and an optional `expiresAt`.

#### Scenario: Token is validated by hash lookup
- **WHEN** a `wks_`-prefixed token is presented
- **THEN** the auth hook SHALL call `storage.validateToken(token)` which hashes the token and returns the matching `WorkspaceToken` or `undefined`
- **AND** the raw token SHALL never be stored as a map key

### Requirement: Token scopes SHALL form a hierarchy and SHALL satisfy required scopes

`scopeSatisfies(tokenScope, requiredScope)` SHALL return true when the token's scope rank (`admin` > `write` > `read`) is greater than or equal to the required scope's rank.

#### Scenario: Admin scope satisfies write and read
- **WHEN** a token has scope `admin` and a route requires `write`
- **THEN** `scopeSatisfies("admin", "write")` SHALL return true

#### Scenario: Read scope does not satisfy write
- **WHEN** a token has scope `read` and a route requires `write`
- **THEN** `scopeSatisfies("read", "write")` SHALL return false

### Requirement: RBAC SHALL map roles to a fixed permission set and SHALL scope-token-derive a role

The `ROLE_PERMISSIONS` table SHALL grant permissions to four roles (`owner` > `admin` > `member` > `viewer`). `scopeToRole` SHALL map a token scope to an effective role (`admin`→`admin`, `write`→`member`, `read`→`viewer`).

#### Scenario: Owner has all permissions including delete
- **WHEN** `roleHasPermission("owner", "workspace:delete")` is called
- **THEN** it SHALL return true

#### Scenario: Scope-derived role grants permission
- **WHEN** `scopeHasPermission("write", "requests:write")` is called
- **THEN** it SHALL return true (write scope maps to `member`, which grants `requests:write`)

### Requirement: Workspace auth SHALL run as a global onRequest hook distinguishing workspace tokens from the gateway token

When enabled, `registerWorkspaceAuth` SHALL add an `onRequest` hook that skips OPTIONS, `/healthz`, and model-discovery routes. For a `wks_`-prefixed token it SHALL validate against workspace storage and inject context; for a non-`wks_` token it SHALL constant-time-compare against the gateway token.

#### Scenario: Workspace token authenticates and injects context
- **WHEN** a request presents a valid `wks_` token for an active workspace
- **THEN** the hook SHALL set `request.workspace` and `request.workspaceModelConfig` and allow the request

#### Scenario: Non-workspace token falls through to gateway auth
- **WHEN** a request presents a non-`wks_` token and gateway auth is configured
- **THEN** the hook SHALL constant-time-compare it against the gateway token and reject on mismatch

### Requirement: Workspace context SHALL be injectable via the X-Workspace-Id header independently of token auth

When enabled, `registerWorkspaceContext` SHALL add an `onRequest` hook that skips `/healthz` and `/admin/workspaces*`. A presented `X-Workspace-Id` SHALL resolve the workspace; a missing header SHALL fall back to global config.

#### Scenario: Valid header injects workspace context
- **WHEN** a request carries `X-Workspace-Id: <active-workspace-id>`
- **THEN** the hook SHALL set `request.workspace` and `request.workspaceModelConfig`

#### Scenario: Unknown workspace id returns 404
- **WHEN** a request carries `X-Workspace-Id: <unknown>`
- **THEN** the hook SHALL return HTTP 404 with an `invalid_request_error`

### Requirement: Usage tracking SHALL record per-workspace token usage for successful model-route calls

`registerUsageTracking` SHALL add an `onResponse` hook that records a `UsageRecord` only for 2xx responses on model routes when a workspace context is present.

#### Scenario: Successful model call records usage
- **WHEN** a workspace-contextual request to a model route returns 2xx
- **THEN** the hook SHALL call `storage.recordUsage` with token counts and estimated cost

#### Scenario: Non-2xx or non-model-route is not recorded
- **WHEN** a workspace-contextual request returns 4xx/5xx or targets a non-model route
- **THEN** the hook SHALL NOT record usage

### Requirement: An admin API SHALL expose workspace, token, member, and usage management under /admin/workspaces

`src/routes/admin-workspaces.ts` SHALL register CRUD routes under `/admin/workspaces` and sub-resources. All admin routes SHALL require the gateway auth token (NOT workspace tokens), enforced by the fail-closed `/admin/*` guard in `src/app.ts`.

#### Scenario: Admin list workspaces
- **WHEN** an authenticated `GET /admin/workspaces?status=active&limit=10` is sent
- **THEN** the route SHALL return a JSON object with a `data` field containing an array of matching workspaces

#### Scenario: Admin creates a workspace token
- **WHEN** an authenticated `POST /admin/workspaces/:id/tokens` with `{ name, scopes, expiresAt? }` is sent
- **THEN** the route SHALL return the raw token once and store only its hash

### Requirement: Workspace state SHALL be in-memory and per-process

`InMemoryWorkspaceStorage` SHALL hold all workspace state in process-local maps. State SHALL NOT persist across restarts.

#### Scenario: Restart loses workspace state
- **WHEN** the gateway process restarts
- **THEN** all workspace, token, member, and usage state SHALL be lost (a cold start)
