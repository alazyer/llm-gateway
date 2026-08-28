# incoming-auth Specification

## Purpose
TBD - created by archiving change gateway-security-health. Update Purpose after archive.

## Requirements

### Requirement: Gateway SHALL support configurable incoming request authentication
The gateway SHALL validate incoming requests against a configured gateway auth token when authentication is enabled. Authentication SHALL be optional and disabled by default for backward compatibility.

#### Scenario: Auth enabled — valid token accepted
- **WHEN** `gateway_auth_token_env` is configured with a non-empty env var value and a request includes a matching `x-api-key` header or `Authorization: Bearer <token>` header
- **THEN** the gateway SHALL process the request normally

#### Scenario: Auth enabled — invalid token rejected
- **WHEN** `gateway_auth_token_env` is configured and a request includes a non-matching or empty auth header
- **THEN** the gateway SHALL return HTTP 401 Unauthorized with an appropriate error body

#### Scenario: Auth enabled — missing token rejected
- **WHEN** `gateway_auth_token_env` is configured and a request includes no auth header
- **THEN** the gateway SHALL return HTTP 401 Unauthorized

#### Scenario: Auth disabled — no validation
- **WHEN** `gateway_auth_token_env` is not configured
- **THEN** the gateway SHALL skip auth validation and process all requests (current behavior)

### Requirement: Auth validation SHALL apply to all data endpoints but not health/metadata discovery

The gateway SHALL require authentication on `POST /responses`, `POST /v1/responses`, `POST /v1/chat/completions`, `POST /v1/messages`, and `POST /v1/messages/count_tokens`. `GET /healthz`, `GET /models`, `GET /v1/models`, and `GET /models/:model` SHALL NOT require authentication. **All `/admin/*` routes (both GET reads and mutations) SHALL require authentication regardless of whether `gateway_auth_token` is configured** (fail-closed for admin): when a gateway auth token is configured, `/admin/*` requests require a matching token; when no gateway auth token is configured, all `/admin/*` requests SHALL be rejected. Admin reads are included in the fail-closed posture because they surface privileged information (model names, chain topology, upstream URL fragments, gateway/DB state) — a method-discriminating hook that exempts GET reads would be both fiddlier and easier to bypass, so the guard SHALL cover every method under `/admin/*`. This is the inverse of the data-endpoint posture, where authentication remains optional and disabled by default for backward compatibility — admin is the privileged, reconfigurable surface (it can change upstream URLs, API keys, and chain fallback order) and SHALL be fail-closed. Admin mutation request bodies SHALL be validated with Zod schemas (consistent with `src/routes/admin-workspaces.ts`), replacing the direct `request.body as X` casts.

**Status-code semantics (fail-closed).** When no gateway auth token is configured, `/admin/*` requests SHALL be rejected with HTTP **401** (authenticate; none configured). When a gateway auth token IS configured but the caller presents a missing/non-matching token, the request SHALL be rejected with HTTP **403** (authenticated-but-not-allowed / forbidden). This 401-no-token / 403-bad-token split matches HTTP semantics and reconciles the two existing precedents — `sendAuthError` (401, `src/auth.ts:75`) on the data-route path and the `/api/proxy-token` + `/api/channels` self-gates (403, `src/app.ts:144`/`165`).

#### Scenario: Data endpoint requires auth
- **WHEN** auth is enabled and a POST endpoint is called without valid auth
- **THEN** the gateway SHALL return 401 before processing the request body

#### Scenario: Health/metadata endpoint accessible without auth
- **WHEN** auth is enabled and `GET /healthz` or `GET /v1/models` is called without auth
- **THEN** the gateway SHALL process the request normally

#### Scenario: All `/admin/*` routes require auth even when no gateway token is configured — GET reads included
- **WHEN** `gateway_auth_token_env` is NOT configured (the default-open posture for data endpoints) and a request is made to any `/admin/*` route, including GET reads (`GET /admin/models`, `/admin/models/:name`, `/admin/chains`, `/admin/chains/:name`, `/admin/status`, `/admin/database`)
- **THEN** the gateway SHALL reject the request with HTTP 401 (fail-closed for admin: authenticate, none configured), rather than processing it as open — covering both GET reads and POST/PUT/PATCH/DELETE mutations

#### Scenario: Admin request with valid token succeeds
- **WHEN** `gateway_auth_token_env` is configured and an `/admin/*` request (read or mutation) includes a matching gateway auth token
- **THEN** the gateway SHALL process the request normally

#### Scenario: Admin request with missing or wrong token returns 403 when a token is configured
- **WHEN** `gateway_auth_token_env` is configured and an `/admin/*` request includes a missing or non-matching token
- **THEN** the gateway SHALL reject the request with HTTP 403 (authenticated-but-not-allowed), distinguishing it from the 401 "no token configured" case

#### Scenario: Admin mutation bodies validated by Zod
- **WHEN** an authenticated admin mutation request (`POST /admin/...` for model/chain/config create/update) includes a malformed request body
- **THEN** the gateway SHALL return HTTP 400 (via Zod `parse`/`safeParse`), rather than casting the body directly and propagating malformed input to the repository layer

### Requirement: Anthropic-compatible clients SHALL use x-api-key header
Claude Code sends `x-api-key` for Anthropic auth. The gateway SHALL accept `x-api-key` as a valid auth header alongside `Authorization: Bearer`.

#### Scenario: x-api-key header accepted
- **WHEN** auth is enabled and a request includes `x-api-key: <token>` matching the configured value
- **THEN** the gateway SHALL process the request normally

#### Scenario: Authorization Bearer header accepted
- **WHEN** auth is enabled and a request includes `Authorization: Bearer <token>` matching the configured value
- **THEN** the gateway SHALL process the request normally

### Requirement: Gateway SHALL issue scoped proxy tokens for VS Code extension connections
The gateway SHALL provide an authenticated proxy-token issuance endpoint for VS Code extensions and SHALL scope issued tokens to Copilot proxy WebSocket access.

#### Scenario: Authenticated token request succeeds
- **WHEN** gateway auth is enabled and a client with valid gateway credentials requests a Copilot proxy token
- **THEN** the gateway SHALL issue a proxy token with an expiry timestamp

#### Scenario: Unauthenticated token request rejected
- **WHEN** gateway auth is enabled and a client without valid gateway credentials requests a Copilot proxy token
- **THEN** the gateway SHALL reject the request with HTTP 401

#### Scenario: Proxy token has limited lifetime
- **WHEN** the gateway issues a proxy token
- **THEN** the token SHALL expire no later than the configured proxy-token lifetime

### Requirement: Gateway SHALL validate proxy tokens separately from incoming request auth
The gateway SHALL validate proxy tokens for `/ws/copilot-proxy` connections without changing the existing `x-api-key` and `Authorization: Bearer` validation behavior for HTTP data endpoints.

#### Scenario: Proxy token accepted for WebSocket only
- **WHEN** an extension presents a valid proxy token to `/ws/copilot-proxy`
- **THEN** the gateway SHALL authorize the WebSocket connection
- **AND** the same token SHALL NOT automatically grant access to HTTP data endpoints unless it is also the configured gateway auth token

#### Scenario: Gateway auth remains unchanged
- **WHEN** a CLI client calls `POST /v1/chat/completions` or `POST /v1/messages`
- **THEN** the gateway SHALL continue applying existing gateway auth semantics for `x-api-key` and `Authorization: Bearer`

#### Scenario: Copilot credentials never accepted by gateway
- **WHEN** a client attempts to authenticate to the gateway using Copilot or VS Code credentials
- **THEN** the gateway SHALL NOT treat those credentials as valid proxy or request credentials
