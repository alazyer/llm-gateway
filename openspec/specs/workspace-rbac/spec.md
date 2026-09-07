# workspace-rbac Specification

## Purpose

Descriptive specification of the workspace subsystem and its role-based access
control as implemented in `src/workspace/*` and `src/routes/admin-workspaces.ts`.
The workspace subsystem adds optional multi-tenant isolation on top of the
gateway's single shared-token auth model: a workspace is an owned, taggable
tenant with its own model allow-list/aliases, API tokens, members-and-roles,
and usage records. Workspace tokens (`wks_`-prefixed) are validated against an
in-memory store and grant scoped permissions; the gateway auth token still
authenticates the admin surface. This spec describes behavior as it exists
today — in-memory storage, per-process state, no persistence across restarts.

## Requirements

### Requirement: Workspaces SHALL be first-class tenant entities with a status lifecycle

A workspace SHALL have an id, name, display name, owner id, status
(`active` | `suspended` | `deleted`), tags, and timestamps. Workspaces SHALL be
created, listed (with optional status filter + limit/offset), updated, and
deleted through `WorkspaceStorage`. A workspace that is not `active` SHALL be
treated as ineligible to serve requests.

#### Scenario: Workspace is created and retrieved
- **WHEN** a workspace is created via `createWorkspace({ name, displayName, ownerId, tags? })`
- **THEN** storage SHALL return a `Workspace` with status `active`, generated id, and ISO timestamps
- **AND** SHALL automatically add the owner as a member with the `owner` role and create a default model config (empty `allowedModels`, empty `aliases`)
- **AND** `getWorkspace(id)` SHALL return that workspace

#### Scenario: Non-active workspace is rejected on the request path
- **WHEN** a request carries a workspace token whose workspace has status `suspended` or `deleted`
- **THEN** the workspace auth hook SHALL reject the request with HTTP 401

### Requirement: Workspace model configuration SHALL be storable, admin-managed, and injected onto the request context

Each workspace MAY have a `WorkspaceModelConfig` (`allowedModels: string[]`,
`aliases: Record<string, string>`) created with the workspace (default empty
`allowedModels`, empty `aliases`), retrievable and settable via the admin API
(`GET/PUT /admin/workspaces/:id/models`, `GET/PUT /admin/workspaces/:id/aliases`).
On the request path the config SHALL be injected onto
`request.workspaceModelConfig` by both the workspace auth hook (token path)
and the workspace context hook (`X-Workspace-Id` path).

`allowedModels` and `aliases` describe a workspace's intended model allow-list
and name mapping, but enforcement is NOT wired on the request path today: no
route handler reads `request.workspaceModelConfig.allowedModels` to restrict
model resolution, and `aliases` are not resolved against the requested model
at request time. The config is therefore stored, admin-managed, and injected
as data, but does not yet gate model selection. (An empty `allowedModels`
consequently has no restrictive effect — all globally configured models remain
reachable, since no enforcement reads the field.)

#### Scenario: Model config is stored, injected, and admin-retrievable
- **WHEN** a workspace has a `WorkspaceModelConfig` (e.g. `allowedModels: ["glm-5.1"]`, `aliases: { "gpt-4": "glm-5.1" }`)
- **THEN** the config SHALL be retrievable via the admin API and SHALL be injected onto `request.workspaceModelConfig` for requests authenticated with that workspace's token (or carrying its `X-Workspace-Id`)
- **AND** the `allowedModels`/`aliases` values SHALL NOT yet be read to restrict or rewrite the resolved model, because request-path enforcement is not implemented

#### Scenario: Empty allowedModels leaves all global models reachable
- **WHEN** a workspace has `allowedModels: []`
- **THEN** the workspace SHALL be permitted to use any globally configured model (no enforcement reads the field, so an empty list imposes no restriction)

### Requirement: Workspace tokens SHALL be `wks_`-prefixed, SHA-256-hashed at rest, and scope-bounded

A workspace token SHALL be generated as `wks_` + 24 base64url random bytes. The
storage SHALL store only the SHA-256 hex hash (`tokenHash`), never the raw
token; `validateToken(rawToken)` SHALL hash the presented token and look up the
record. A token SHALL carry one or more `TokenScope` values
(`read` | `write` | `admin`) and an optional `expiresAt`. Tokens SHALL be
listable and revocable by id.

#### Scenario: Token is validated by hash lookup
- **WHEN** a `wks_`-prefixed token is presented
- **THEN** the auth hook SHALL call `storage.validateToken(token)` which hashes the token and returns the matching `WorkspaceToken` or `undefined`
- **AND** the raw token SHALL never be stored as a map key

#### Scenario: Expired token is invalid
- **WHEN** a token's `expiresAt` is set and in the past
- **THEN** `validateToken` SHALL treat the token as invalid and SHALL remove the expired token record from storage

### Requirement: Token scopes SHALL form a hierarchy and SHALL satisfy required scopes

`scopeSatisfies(tokenScope, requiredScope)` SHALL return true when the token's
scope rank (`admin` > `write` > `read`) is greater than or equal to the required
scope's rank.

#### Scenario: Admin scope satisfies write and read
- **WHEN** a token has scope `admin` and a route requires `write`
- **THEN** `scopeSatisfies("admin", "write")` SHALL return true

#### Scenario: Read scope does not satisfy write
- **WHEN** a token has scope `read` and a route requires `write`
- **THEN** `scopeSatisfies("read", "write")` SHALL return false

### Requirement: RBAC SHALL map roles to a fixed permission set and SHALL scope-token-derive a role

The `ROLE_PERMISSIONS` table SHALL grant permissions to four roles
(`owner` > `admin` > `member` > `viewer`). `scopeToRole` SHALL map a token scope
to an effective role (`admin`→`admin`, `write`→`member`, `read`→`viewer`).
`scopeHasPermission` SHALL derive the role from a scope and check the table.
`userHasPermission` SHALL look up a member's role from storage and check.

#### Scenario: Owner has all permissions including delete
- **WHEN** `roleHasPermission("owner", "workspace:delete")` is called
- **THEN** it SHALL return true

#### Scenario: Viewer cannot write
- **WHEN** `roleHasPermission("viewer", "models:write")` is called
- **THEN** it SHALL return false

#### Scenario: Scope-derived role grants permission
- **WHEN** `scopeHasPermission("write", "requests:write")` is called
- **THEN** it SHALL return true (write scope maps to `member`, which grants `requests:write`)

### Requirement: Workspace auth SHALL run as a global onRequest hook and SHALL distinguish workspace tokens from the gateway token

When enabled, `registerWorkspaceAuth` SHALL add an `onRequest` hook that skips
OPTIONS preflight, `/healthz`, and model-discovery routes. For a presented
`wks_`-prefixed token it SHALL validate against workspace storage, reject on
invalid/inactive workspace, and inject `request.workspace` +
`request.workspaceModelConfig` + `request.workspaceToken`. For a non-`wks_`
token it SHALL compare against the configured gateway auth token using
constant-time comparison. Missing token with gateway auth configured SHALL
reject; missing token with no gateway auth SHALL allow through.

#### Scenario: Workspace token authenticates and injects context
- **WHEN** a request presents a valid `wks_` token for an active workspace
- **THEN** the hook SHALL set `request.workspace` and `request.workspaceModelConfig` and allow the request

#### Scenario: Non-workspace token falls through to gateway auth
- **WHEN** a request presents a token that is not `wks_`-prefixed and gateway auth is configured
- **THEN** the hook SHALL constant-time-compare it against the gateway token and reject on mismatch

#### Scenario: Skipped routes bypass workspace auth
- **WHEN** a request is `OPTIONS` or targets `/healthz`, `/models`, `/v1/models`, `/models/:model`, or `/v1/models/:model`
- **THEN** the hook SHALL allow the request without token validation

### Requirement: Workspace context SHALL be injectable via the X-Workspace-Id header independently of token auth

When enabled, `registerWorkspaceContext` SHALL add an `onRequest` hook that
skips `/healthz` and `/admin/workspaces*`. A presented `X-Workspace-Id` header
SHALL resolve the workspace; a missing or non-existent workspace SHALL NOT 404
when no header is present (falls back to global config), but a presented id
that does not resolve SHALL 404, and a resolved non-active workspace SHALL 403.
On success the hook SHALL inject `request.workspace` + `request.workspaceModelConfig`.

#### Scenario: Valid header injects workspace context
- **WHEN** a request carries `X-Workspace-Id: <active-workspace-id>`
- **THEN** the hook SHALL set `request.workspace` and `request.workspaceModelConfig`

#### Scenario: Unknown workspace id returns 404
- **WHEN** a request carries `X-Workspace-Id: <unknown>`
- **THEN** the hook SHALL return HTTP 404 with an `invalid_request_error`

#### Scenario: No header falls back to global config
- **WHEN** a request carries no `X-Workspace-Id` header
- **THEN** the hook SHALL allow the request through without workspace context

### Requirement: Usage tracking SHALL record per-workspace token usage for successful model-route calls

`registerUsageTracking` SHALL add an `onResponse` hook that, when enabled and a
workspace context is present, records a `UsageRecord` (workspaceId, model,
route, prompt/completion/total tokens, estimated cost) only for 2xx responses
on model routes (`/responses`, `/v1/responses`, `/v1/chat/completions`,
`/v1/messages`, `/v1/messages/count_tokens`). Cost SHALL be estimated via
`estimateCostUsd` against a fixed per-1K-token pricing table, with a minimal
default for unknown models. `recordRequestUsage` SHALL provide the reliable
handler-level recording path.

#### Scenario: Successful model call records usage
- **WHEN** a workspace-contextual request to a model route returns 2xx
- **THEN** the hook SHALL call `storage.recordUsage` with token counts and estimated cost

#### Scenario: Non-2xx or non-model-route is not recorded
- **WHEN** a workspace-contextual request returns 4xx/5xx or targets a non-model route
- **THEN** the hook SHALL NOT record usage

### Requirement: An admin API SHALL expose workspace, token, member, and usage management under /admin/workspaces

`src/routes/admin-workspaces.ts` SHALL register CRUD routes under
`/admin/workspaces` and sub-resources (`/:id/models`, `/:id/aliases`,
`/:id/tokens`, `/:id/tokens/:tokenId`, `/:id/members`, `/:id/members/:userId`,
`/:id/usage`, `/:id/usage/daily`, `/:id/usage/models`). All admin routes SHALL
require the gateway auth token (NOT workspace tokens) — enforced by the
fail-closed `/admin/*` guard in `src/app.ts`. Request bodies SHALL be validated
with Zod schemas.

#### Scenario: Admin list workspaces
- **WHEN** an authenticated `GET /admin/workspaces?status=active&limit=10` is sent
- **THEN** the route SHALL return a JSON object with a `data` field containing an array of matching workspaces

#### Scenario: Admin creates a workspace token
- **WHEN** an authenticated `POST /admin/workspaces/:id/tokens` with `{ name, scopes, expiresAt? }` is sent
- **THEN** the route SHALL return the raw token once and store only its hash

### Requirement: Workspace state SHALL be in-memory and per-process

`InMemoryWorkspaceStorage` SHALL hold workspaces, model configs, tokens (by
hash and by id), members, and usage records in process-local maps. State SHALL
NOT persist across restarts and SHALL NOT be shared across instances. This is
parity with the in-memory rate limiter and copilot-proxy token store.

#### Scenario: Restart loses workspace state
- **WHEN** the gateway process restarts
- **THEN** all workspace, token, member, and usage state SHALL be lost (a cold start)
