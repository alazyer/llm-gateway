# incoming-auth Specification

## MODIFIED Requirements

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
