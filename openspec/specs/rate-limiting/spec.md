# rate-limiting Specification

## Purpose

Descriptive specification of the gateway's request rate limiting as
implemented in `src/rate-limit.ts` (`createIpRateLimiter`) and wired as a global
`onRequest` hook in `src/app.ts`. The limiter protects the POST data endpoints
from a single noisy credential by enforcing a per-credential sliding-window
cap, returning HTTP 429 with a `Retry-After` header before the request reaches
an upstream provider. This spec describes behavior as it exists today and
supersedes the now-stale per-IP description in `gateway-auth-hardening`
(see Non-goals / Reconciliation below).

## Requirements

### Requirement: The gateway SHALL enforce an in-memory sliding-window rate limit keyed on the resolved client identity

The limiter SHALL be `createIpRateLimiter({ windowMs, maxRequests, maxEntries })`,
holding a `Map<string, number[]>` of request timestamps keyed on the resolved
client identity. The window SHALL be 60 seconds. On each `check(key, now)` the
limiter SHALL drop timestamps older than `now - windowMs`, then admit the
request iff the in-window count is strictly below `maxRequests`. On reject the
limiter SHALL NOT append a timestamp and SHALL return
`{ limited: true, retryAfterSeconds }`.

#### Scenario: Under-limit request is admitted
- **WHEN** a key's in-window count is below `maxRequests`
- **THEN** `check` SHALL return `{ limited: false }` and append `now` to the key's timestamp list

#### Scenario: At-or-over-limit request is rejected
- **WHEN** a key's in-window count is greater than or equal to `maxRequests`
- **THEN** `check` SHALL return `{ limited: true, retryAfterSeconds }` and SHALL NOT append a timestamp

### Requirement: The rate-limit key SHALL be a truncated SHA-256 hash of the presented auth token when authenticated, falling back to request.ip

When the caller presents a gateway auth token, the key SHALL be
`sha256(token).slice(0, 16)` — the raw token SHALL NEVER be stored as a map key
(privacy). When no token is presented (auth disabled), the key SHALL be
`request.ip`. Under the single-shared-token gateway-auth model every
authenticated caller collapses to one key (per-credential, not per-user);
per-user budgets are the ai-chat limiter's job, not this limiter's.

#### Scenario: Authenticated key is a token hash
- **WHEN** a request presents a gateway auth token
- **THEN** the rate-limit key SHALL be the first 16 hex chars of the token's SHA-256 hash, and the raw token SHALL NOT appear as a map key

#### Scenario: Unauthenticated key is the client IP
- **WHEN** a request presents no auth token
- **THEN** the rate-limit key SHALL be `request.ip`

### Requirement: The limiter SHALL register as a global onRequest hook only when auth is configured AND rate_limit_rpm > 0

`registerRateLimitHook` SHALL register the hook iff
`config.gatewayAuthToken` is set AND `config.rateLimitRpm > 0`. When
`rate_limit_rpm` is 0 or unset the limiter SHALL stay inactive (default
disabled posture for backward compatibility is achieved by the >0 gate, not by
a 0 default — see Reconciliation). When `rate_limit_rpm > 0` but auth is NOT
configured, the limiter SHALL stay inactive and SHALL log a startup warning.

#### Scenario: No auth, no limiting
- **WHEN** `gateway_auth_token_env` is not configured
- **THEN** the rate limiter SHALL NOT be registered, regardless of `rate_limit_rpm`

#### Scenario: RPM set without auth logs a warning and stays inactive
- **WHEN** `rate_limit_rpm > 0` and `gateway_auth_token_env` is not set
- **THEN** the gateway SHALL log a startup warning and SHALL NOT enforce rate limiting

### Requirement: The limiter SHALL apply only to POST data endpoints, gated method-first against the auth-skip set

The hook SHALL short-circuit (skip limiting) for: `OPTIONS` requests, any
non-`POST` method, and any URL in `isAuthSkippedPath` (`src/auth.ts` — the
single source of truth: `/healthz`, `/models`, `/v1/models`, `/models/:model`,
`/v1/models/:model`, `/ws/copilot-proxy`, `/metrics`). The gate is method-first
plus URL: a request is limited only when method is `POST` AND the URL is not
skipped. `GET /metrics` is therefore never rate-limited.

#### Scenario: OPTIONS preflight is exempt
- **WHEN** an `OPTIONS` request arrives
- **THEN** the limiter SHALL NOT evaluate or count the request

#### Scenario: GET discovery is exempt
- **WHEN** a `GET /models` or `GET /healthz` request arrives
- **THEN** the limiter SHALL NOT evaluate or count the request

#### Scenario: POST data endpoint is limited
- **WHEN** a `POST /v1/chat/completions` (or other data endpoint) arrives and the limiter is active
- **THEN** the limiter SHALL evaluate `check` for the resolved key

### Requirement: An over-limit request SHALL return HTTP 429 with a Retry-After header and an endpoint-native body

On reject the hook SHALL send `429` with a `Retry-After` header (integer
seconds). The body SHALL be endpoint-native: Anthropic paths
(`/v1/messages`, `/v1/messages/count_tokens`) receive
`{ type: "error", error: { type: "rate_limit_error", message } }`; all other
paths receive `{ error: { message, type: "rate_limit_error" } }`. The hook SHALL
also increment `gateway_rate_limit_hits_total` by surface before sending.

#### Scenario: Anthropic path gets Anthropic-shaped 429
- **WHEN** a POST `/v1/messages` is over limit
- **THEN** the response SHALL be 429 with `Retry-After` and a body of shape `{ type: "error", error: { type: "rate_limit_error", ... } }`

#### Scenario: Non-Anthropic path gets OpenAI-shaped 429
- **WHEN** a POST `/v1/chat/completions` is over limit
- **THEN** the response SHALL be 429 with `Retry-After` and a body of shape `{ error: { message, type: "rate_limit_error" } }`

### Requirement: Retry-After SHALL be derived from the oldest in-window timestamp, clamped to at least 1 second

On reject `retryAfterSeconds` SHALL be `max(1, ceil((windowMs - (now - oldest)) / 1000))`
where `oldest` is the oldest in-window timestamp for the key. It SHALL always
be at least 1.

#### Scenario: Retry-After reflects time until the oldest request exits the window
- **WHEN** a key is rejected and its oldest in-window request is 10s old (window 60s)
- **THEN** `retryAfterSeconds` SHALL be approximately `ceil((60000 - (now - oldest)) / 1000)`, never below 1

### Requirement: The in-memory Map SHALL be size-bounded by maxEntries with idle-then-oldest eviction

When a NEW key would overflow `maxEntries`, the limiter SHALL first sweep idle
keys (empty in-window arrays — no recent activity), then if still at capacity
evict the oldest key (by first timestamp). This runs ONLY on overflow, so the
hot path (Map in-bounds) stays O(1). An existing key already in the Map does
NOT trigger eviction — only a genuinely new key overflows.

#### Scenario: Idle keys are swept first on overflow
- **WHEN** the Map is at `maxEntries` and a new key arrives while some keys have empty in-window arrays
- **THEN** the limiter SHALL delete idle keys before inserting the new key

#### Scenario: Oldest active key evicted when all keys are active
- **WHEN** the Map is at `maxEntries`, all keys have in-window activity, and a new key arrives
- **THEN** the limiter SHALL evict the key with the oldest first timestamp before inserting the new key

### Requirement: Limiter state SHALL be in-memory and per-process

The windows Map SHALL be process-local; state SHALL NOT persist across
restarts and SHALL NOT be shared across instances (no Redis). This is parity
with the in-memory circuit-breaker registry and token store.

#### Scenario: Restart loses limiter state
- **WHEN** the gateway process restarts
- **THEN** all rate-limit windows SHALL be lost and every key starts from zero

## Reconciliation with gateway-auth-hardening

The `gateway-auth-hardening` spec's "per-IP rate limiting" requirement
describes the limiter as "keyed on `request.ip`". That description is STALE
relative to the current implementation: the limiter is now keyed on a
truncated SHA-256 hash of the presented gateway auth token (falling back to
`request.ip` only when unauthenticated), and adds the `maxEntries` bounded
eviction and `rate_limit_map_max_entries` config. This `rate-limiting` spec is
the canonical description of current behavior. The `gateway-auth-hardening`
spec's rate-limit requirement should be reconciled (in a future change owned
by that capability) to point here rather than re-describe the mechanism.

**Default-RPM note.** `rate_limit_rpm` defaults to `60` in the Zod schema
(`src/config.ts`). However, the limiter is active only when auth is
configured AND `rate_limit_rpm > 0`; with no auth configured the default 60
is inert. There is no contradiction between `gateway-auth-hardening`'s stated
"default 60 requests per 60-second window" and the config — both say 60. The
only gap is that `gateway-auth-hardening` describes the key as `request.ip`,
which this spec corrects.
