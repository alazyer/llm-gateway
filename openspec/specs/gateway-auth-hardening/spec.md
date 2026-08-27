# gateway-auth-hardening Specification

## Purpose
Constant-time token comparison, per-IP rate limiting on data endpoints, and bounded token store for the copilot-proxy subsystem.

## Requirements

### Requirement: Auth token comparison SHALL use constant-time equality

The gateway SHALL compare the provided auth token against the configured gateway auth token using a constant-time comparison algorithm (`crypto.timingSafeEqual`). This prevents timing side-channel attacks that could reveal the token character-by-character. The comparison SHALL be implemented as a shared helper applied on both the gateway-auth path (`src/auth.ts` `registerAuthHook`) and the workspace-auth gateway-token fallback path (`src/workspace/auth.ts`). Because `crypto.timingSafeEqual` throws a `RangeError` when the two buffers differ in length, the comparison SHALL first check that the provided and expected tokens are of equal length and reject (HTTP 401) immediately on a length mismatch; this length guard is safe because the configured token's length is not a sensitive value — only its bytes are, and those are compared in constant time. The comparison SHALL cover both the `x-api-key` and `Authorization: Bearer` extraction paths (both flow through the single extracted-token value in each module). A missing or empty provided token SHALL short-circuit to 401 without invoking `timingSafeEqual`.

#### Scenario: Valid token accepted with constant-time comparison
- **WHEN** `gateway_auth_token_env` is configured and a request includes a matching auth token (via either `x-api-key` or `Authorization: Bearer`)
- **THEN** the gateway SHALL process the request normally, and the comparison SHALL execute in constant time via `crypto.timingSafeEqual` regardless of token content

#### Scenario: Invalid token rejected without timing variance
- **WHEN** `gateway_auth_token_env` is configured and a request includes a non-matching auth token of equal length to the expected token
- **THEN** the gateway SHALL return HTTP 401, and the byte-level comparison SHALL execute via `crypto.timingSafeEqual` so the comparison time SHALL NOT vary based on the number of matching characters between the provided and expected tokens

#### Scenario: Token length mismatch handled safely
- **WHEN** the provided token length differs from the expected token length
- **THEN** the gateway SHALL return HTTP 401 via the length guard without invoking `crypto.timingSafeEqual` (which would throw on mismatched lengths), so the comparison SHALL NOT leak the expected token's content or throw a `RangeError`

#### Scenario: Both `x-api-key` and `Authorization: Bearer` extraction paths covered
- **WHEN** auth is enabled and a request includes a matching token via `x-api-key` on one call and via `Authorization: Bearer <token>` on another
- **THEN** both SHALL be compared against the expected token using the same constant-time comparison, on both the gateway-auth path (`src/auth.ts`) and the workspace-auth gateway-token fallback path (`src/workspace/auth.ts`)

#### Scenario: Missing or empty token short-circuits without constant-time compare
- **WHEN** `gateway_auth_token_env` is configured and a request includes no auth header or an empty token
- **THEN** the gateway SHALL return HTTP 401 without invoking `crypto.timingSafeEqual`

### Requirement: Gateway SHALL enforce per-IP rate limiting when auth is enabled

The gateway SHALL limit the number of requests per client IP address per minute on the POST data endpoints (`/responses`, `/v1/responses`, `/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`). Rate limiting SHALL only be active when `gateway_auth_token_env` is configured. The limiter SHALL be an in-memory sliding-window counter keyed on `request.ip`, reusing the `Map<string, number[]>` pattern already in `src/routes/ai-chat.ts`, applied as a Fastify `onRequest` hook so the limit is enforced before the request body is parsed. The hook SHALL be registered as a path-guarded global `app.addHook("onRequest", ...)` in `src/app.ts` (not a per-route option), because the five data routes are defined inside the `responsesRoutes` plugin (`app.register(responsesRoutes, ...)`, `app.ts:209`), which owns its own route definitions — a global hook is the minimal-diff way to cover all five without editing inside the plugin; the hook internally gates on the five-route match (or non-skipped URL + POST method). The limit and window SHALL be configurable via `rate_limit_rpm` (default 60 requests per 60-second window per IP). A `rate_limit_rpm` of 0 or unset SHALL disable limiting regardless of auth status. When rate limiting is disabled (default), all requests pass through. When the limit is exceeded, the gateway SHALL return HTTP 429 with a `Retry-After` header (seconds). When `rate_limit_rpm` is set but `gateway_auth_token_env` is NOT configured, the gateway SHALL NOT enforce rate limiting and SHALL log a startup warning. The limiter SHALL NOT apply to `GET /healthz`, `GET /models`, `GET /v1/models`, or `GET /models/:model` — the gate is method-first: the limiter applies to a request only when the URL is not in `isAuthSkippedPath` (`src/auth.ts:4-22`, the existing single source of truth for the skipped discovery set) AND the method is POST (or the request is one of the five explicit data routes), so a `isAuthSkippedPath`-based URL gate plus a POST-method check together form the apply/don't-apply decision.

#### Scenario: Rate limit not configured — no limiting
- **WHEN** `rate_limit_rpm` is 0 or not configured
- **THEN** the gateway SHALL NOT enforce any rate limiting, regardless of auth status

#### Scenario: Rate limit configured and auth enabled — under limit
- **WHEN** `rate_limit_rpm` is set to N > 0 and `gateway_auth_token_env` is configured and a client IP has made fewer than N requests in the current window
- **THEN** the gateway SHALL process the request normally

#### Scenario: Rate limit configured and auth enabled — over limit
- **WHEN** `rate_limit_rpm` is set to N > 0 and `gateway_auth_token_env` is configured and a client IP has made N or more requests in the current window
- **THEN** the gateway SHALL return HTTP 429 with a `Retry-After` header indicating the seconds remaining until the oldest in-window request expires

#### Scenario: Rate limit configured but auth disabled — no limiting
- **WHEN** `rate_limit_rpm` is set to N > 0 but `gateway_auth_token_env` is NOT configured
- **THEN** the gateway SHALL NOT enforce rate limiting and SHALL log a startup warning indicating the limiter is inactive because auth is disabled

#### Scenario: Rate limiting applies only to POST data endpoints
- **WHEN** rate limiting is active and a GET request is made to `/healthz`, `/models`, `/v1/models`, or `/models/:model`
- **THEN** the request SHALL NOT count against the rate limit and SHALL NOT be rejected

#### Scenario: Rate limiting enforced before body parsing
- **WHEN** rate limiting is active and a client IP is over the limit
- **THEN** the gateway SHALL return HTTP 429 from the `onRequest` hook before the request body is parsed, so a rate-limited request pays no body-parsing cost

#### Scenario: Rate limiting is in-memory and per-process
- **WHEN** the gateway runs as a single process
- **THEN** the sliding-window counter SHALL be an in-memory `Map<string, number[]>` keyed on `request.ip` (no external/shared store), consistent with the existing `src/routes/ai-chat.ts` limiter

### Requirement: CopilotProxyTokenStore SHALL enforce a maximum token count

The token store SHALL reject new token issuance when the number of active (non-expired) tokens reaches the configured maximum. Expired tokens SHALL be pruned before checking the cap. The cap SHALL be configurable via `maxTokens` (default 10,000), passed through `CopilotProxyTokenStoreOptions` and operator-configurable via the `copilot_proxy_max_tokens` environment/config field (parity with `copilot_proxy_max_inflight_per_connection`, `src/config.ts:86`, which uses the same `z.coerce.number().int().positive().default(...)` env-binding pattern). When at cap (after pruning), `issueToken()` SHALL return `undefined` and the `/api/proxy-token` endpoint SHALL return HTTP 429 with a short fixed `Retry-After` header (e.g. `1`).

#### Scenario: Token issuance when under cap
- **WHEN** `maxTokens` is configured and the store contains fewer than `maxTokens` active tokens (after pruning expired)
- **THEN** `issueToken()` SHALL return a new token

#### Scenario: Token issuance when at cap
- **WHEN** `maxTokens` is configured and the store contains `maxTokens` active tokens (after pruning expired)
- **THEN** `issueToken()` SHALL return `undefined` and the `/api/proxy-token` endpoint SHALL return HTTP 429 with a `Retry-After: 1` header (a short fixed value, because the cap is global, not per-IP — a retrying client SHOULD back off rather than hot-loop), with an error body indicating the proxy-token cap was reached

#### Scenario: Expired tokens reclaimed before cap check
- **WHEN** the store is at cap but some tokens have expired
- **THEN** expired tokens SHALL be pruned first (by the existing `pruneExpired` call that runs before the cap check), potentially freeing slots, and issuance SHALL proceed if under cap after pruning

#### Scenario: Default maxTokens value
- **WHEN** `maxTokens` is not explicitly configured
- **THEN** the default SHALL be 10,000
