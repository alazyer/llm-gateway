# rate-limiting Specification Delta

## Purpose
Author the canonical rate-limiting capability spec, describing the in-memory sliding-window limiter as implemented today in `src/rate-limit.ts` and wired in `src/app.ts`. This supersedes the stale per-IP description in `gateway-auth-hardening` (see Reconciliation).

## ADDED Requirements

### Requirement: The gateway SHALL enforce an in-memory sliding-window rate limit keyed on the resolved client identity

The limiter SHALL be `createIpRateLimiter({ windowMs, maxRequests, maxEntries })`, holding a `Map<string, number[]>` of request timestamps keyed on the resolved client identity. The window SHALL be 60 seconds.

#### Scenario: Under-limit request is admitted
- **WHEN** a key's in-window count is below `maxRequests`
- **THEN** `check` SHALL return `{ limited: false }` and append `now` to the key's timestamp list

#### Scenario: At-or-over-limit request is rejected
- **WHEN** a key's in-window count is greater than or equal to `maxRequests`
- **THEN** `check` SHALL return `{ limited: true, retryAfterSeconds }` and SHALL NOT append a timestamp

### Requirement: The rate-limit key SHALL be a truncated SHA-256 hash of the presented auth token when authenticated, falling back to request.ip

When the caller presents a gateway auth token, the key SHALL be `sha256(token).slice(0, 16)`; the raw token SHALL NEVER be a map key. When no token is presented, the key SHALL be `request.ip`.

#### Scenario: Authenticated key is a token hash
- **WHEN** a request presents a gateway auth token
- **THEN** the rate-limit key SHALL be the first 16 hex chars of the token's SHA-256 hash, and the raw token SHALL NOT appear as a map key

#### Scenario: Unauthenticated key is the client IP
- **WHEN** a request presents no auth token
- **THEN** the rate-limit key SHALL be `request.ip`

### Requirement: The limiter SHALL register as a global onRequest hook only when auth is configured AND rate_limit_rpm > 0

`registerRateLimitHook` SHALL register the hook iff `config.gatewayAuthToken` is set AND `config.rateLimitRpm > 0`. When `rate_limit_rpm > 0` but auth is NOT configured, the limiter SHALL stay inactive and SHALL log a startup warning.

#### Scenario: No auth, no limiting
- **WHEN** `gateway_auth_token_env` is not configured
- **THEN** the rate limiter SHALL NOT be registered, regardless of `rate_limit_rpm`

#### Scenario: RPM set without auth logs a warning and stays inactive
- **WHEN** `rate_limit_rpm > 0` and `gateway_auth_token_env` is not set
- **THEN** the gateway SHALL log a startup warning and SHALL NOT enforce rate limiting

### Requirement: The limiter SHALL apply only to POST data endpoints, gated method-first against the auth-skip set

The hook SHALL skip limiting for `OPTIONS`, non-`POST` methods, and URLs in `isAuthSkippedPath` (`src/auth.ts`).

#### Scenario: OPTIONS preflight is exempt
- **WHEN** an `OPTIONS` request arrives
- **THEN** the limiter SHALL NOT evaluate or count the request

#### Scenario: POST data endpoint is limited
- **WHEN** a `POST /v1/chat/completions` (or other data endpoint) arrives and the limiter is active
- **THEN** the limiter SHALL evaluate `check` for the resolved key

### Requirement: An over-limit request SHALL return HTTP 429 with a Retry-After header and an endpoint-native body

On reject the hook SHALL send `429` with a `Retry-After` header. Anthropic paths receive `{ type: "error", error: { type: "rate_limit_error", ... } }`; others receive `{ error: { message, type: "rate_limit_error" } }`. The hook SHALL also increment `gateway_rate_limit_hits_total` by surface.

#### Scenario: Anthropic path gets Anthropic-shaped 429
- **WHEN** a POST `/v1/messages` is over limit
- **THEN** the response SHALL be 429 with `Retry-After` and a body of shape `{ type: "error", error: { type: "rate_limit_error", ... } }`

#### Scenario: Non-Anthropic path gets OpenAI-shaped 429
- **WHEN** a POST `/v1/chat/completions` is over limit
- **THEN** the response SHALL be 429 with `Retry-After` and a body of shape `{ error: { message, type: "rate_limit_error" } }`

### Requirement: Retry-After SHALL be derived from the oldest in-window timestamp, clamped to at least 1 second

On reject `retryAfterSeconds` SHALL be `max(1, ceil((windowMs - (now - oldest)) / 1000))`.

#### Scenario: Retry-After reflects time until the oldest request exits the window
- **WHEN** a key is rejected and its oldest in-window request is 10s old (window 60s)
- **THEN** `retryAfterSeconds` SHALL be approximately `ceil((60000 - (now - oldest)) / 1000)`, never below 1

### Requirement: The in-memory Map SHALL be size-bounded by maxEntries with idle-then-oldest eviction

When a NEW key would overflow `maxEntries`, the limiter SHALL first sweep idle keys, then evict the oldest key by first timestamp. This runs ONLY on overflow.

#### Scenario: Idle keys are swept first on overflow
- **WHEN** the Map is at `maxEntries` and a new key arrives while some keys have empty in-window arrays
- **THEN** the limiter SHALL delete idle keys before inserting the new key

#### Scenario: Oldest active key evicted when all keys are active
- **WHEN** the Map is at `maxEntries`, all keys have in-window activity, and a new key arrives
- **THEN** the limiter SHALL evict the key with the oldest first timestamp before inserting the new key

### Requirement: Limiter state SHALL be in-memory and per-process

The windows Map SHALL be process-local; state SHALL NOT persist across restarts and SHALL NOT be shared across instances (no Redis).

#### Scenario: Restart loses limiter state
- **WHEN** the gateway process restarts
- **THEN** all rate-limit windows SHALL be lost and every key starts from zero

## Reconciliation
The `gateway-auth-hardening` spec describes the limiter as "keyed on `request.ip`". That is stale: the current limiter keys on a truncated SHA-256 hash of the gateway auth token (falling back to `request.ip` only when unauthenticated) and adds `maxEntries` bounded eviction. This canonical `rate-limiting` spec is the source of truth for current behavior. Reconciling the `gateway-auth-hardening` spec's rate-limit requirement is left to a future change owned by that capability (out of scope here).
