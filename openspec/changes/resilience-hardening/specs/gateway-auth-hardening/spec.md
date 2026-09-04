## MODIFIED Requirements

### Requirement: Gateway SHALL enforce per-token rate limiting when auth is enabled

The gateway SHALL limit the number of requests per client per minute on the POST data endpoints (`/responses`, `/v1/responses`, `/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`). Rate limiting SHALL only be active when `gateway_auth_token_env` is configured. The limiter SHALL be an in-memory sliding-window counter keyed on the **auth-token identity** (a truncated SHA-256 hash of the extracted gateway auth token, so the raw credential is never stored as a limiter key) when the request is authenticated, falling back to `request.ip` when the request carries no auth token. Reusing the `Map<string, number[]>` pattern already in `src/routes/ai-chat.ts`, applied as a Fastify `onRequest` hook so the limit is enforced before the request body is parsed. The hook SHALL be registered as a path-guarded global `app.addHook("onRequest", ...)` in `src/app.ts` (not a per-route option), because the five data routes are defined inside the `responsesRoutes` plugin (`app.register(responsesRoutes, ...)`, `app.ts:209`), which owns its own route definitions — a global hook is the minimal-diff way to cover all five without editing inside the plugin; the hook internally gates on the five-route match (or non-skipped URL + POST method). The limit and window SHALL be configurable via `rate_limit_rpm` (default 60 requests per 60-second window per client identity). A `rate_limit_rpm` of 0 SHALL disable limiting regardless of auth status. When rate limiting is disabled, all requests pass through. When the limit is exceeded, the gateway SHALL return HTTP 429 with a `Retry-After` header (seconds). When `rate_limit_rpm` is set but `gateway_auth_token_env` is NOT configured, the gateway SHALL NOT enforce rate limiting and SHALL log a startup warning. The limiter SHALL NOT apply to `GET /healthz`, `GET /models`, `GET /v1/models`, or `GET /models/:model` — the gate is method-first: the limiter applies to a request only when the URL is not in `isAuthSkippedPath` (`src/auth.ts:4-22`, the existing single source of truth for the skipped discovery set) AND the method is POST (or the request is one of the five explicit data routes), so a `isAuthSkippedPath`-based URL gate plus a POST-method check together form the apply/don't-apply decision. The web `ai-chat` surface's separate `userId`-keyed limiter (`src/routes/ai-chat.ts`) SHALL remain independent and SHALL NOT be unified with this gateway limiter (distinct surface, distinct budget intent, distinct auth model — session `userId` vs gateway token).

#### Scenario: Rate limit not configured — no limiting
- **WHEN** `rate_limit_rpm` is 0 or not configured
- **THEN** the gateway SHALL NOT enforce any rate limiting, regardless of auth status

#### Scenario: Rate limit configured and auth enabled — under limit
- **WHEN** `rate_limit_rpm` is set to N > 0 and `gateway_auth_token_env` is configured and a client identity has made fewer than N requests in the current window
- **THEN** the gateway SHALL process the request normally

#### Scenario: Rate limit configured and auth enabled — over limit
- **WHEN** `rate_limit_rpm` is set to N > 0 and `gateway_auth_token_env` is configured and a client identity has made N or more requests in the current window
- **THEN** the gateway SHALL return HTTP 429 with a `Retry-After` header indicating the seconds remaining until the oldest in-window request expires

#### Scenario: Rate limit configured but auth disabled — no limiting
- **WHEN** `rate_limit_rpm` is set to N > 0 but `gateway_auth_token_env` is NOT configured
- **THEN** the gateway SHALL NOT enforce rate limiting and SHALL log a startup warning indicating the limiter is inactive because auth is disabled

#### Scenario: Rate limiting applies only to POST data endpoints
- **WHEN** rate limiting is active and a GET request is made to `/healthz`, `/models`, `/v1/models`, or `/models/:model`
- **THEN** the request SHALL NOT count against the rate limit and SHALL NOT be rejected

#### Scenario: Rate limiting enforced before body parsing
- **WHEN** rate limiting is active and a client identity is over the limit
- **THEN** the gateway SHALL return HTTP 429 from the `onRequest` hook before the request body is parsed, so a rate-limited request pays no body-parsing cost

#### Scenario: Rate limiting is in-memory and per-process
- **WHEN** the gateway runs as a single process
- **THEN** the sliding-window counter SHALL be an in-memory `Map<string, number[]>` keyed on the client identity (no external/shared store), consistent with the existing `src/routes/ai-chat.ts` limiter

#### Scenario: Authenticated request keys on the token identity, not the IP
- **WHEN** rate limiting is active and a request carries a gateway auth token (via `x-api-key` or `Authorization: Bearer`)
- **THEN** the limiter SHALL key on a truncated SHA-256 hash of the extracted token (not `request.ip`), so two clients behind the same NAT/VPN egress IP presenting distinct credentials get distinct budgets; the raw token SHALL NOT appear as a Map key

#### Scenario: Unauthenticated request falls back to IP keying
- **WHEN** rate limiting is active and a request carries no auth token
- **THEN** the limiter SHALL key on `request.ip` (the IP fallback), so unauthenticated traffic is still bounded per-IP

#### Scenario: Default `rate_limit_rpm` is 60 (reconciled with the spec)
- **WHEN** `rate_limit_rpm` is not explicitly configured
- **THEN** the default SHALL be 60 requests per 60-second window per client identity (matching the spec's stated default), NOT 0; the limiter remains inert unless `gateway_auth_token_env` is also configured, so the default change does not affect unauthenticated default deployments

#### Scenario: Existing explicit `rate_limit_rpm` overrides the default
- **WHEN** an operator has set `rate_limit_rpm` in the environment/config
- **THEN** the explicit value SHALL take precedence over the reconciled default of 60 (no behavior change for deployments that already set the env var)

#### Scenario: The ai-chat `userId` limiter remains separate
- **WHEN** a request is made to the web `ai-chat` surface
- **THEN** the ai-chat surface's own `userId`-keyed limiter (`src/routes/ai-chat.ts`) SHALL apply independently and SHALL NOT coordinate with the gateway per-token limiter (distinct surface and budget)

## ADDED Requirements

### Requirement: The rate-limit Map SHALL be size-bounded with eviction
The in-memory `Map<string, number[]>` used by the rate limiter SHALL be bounded by a configurable maximum entry count (`rate_limit_map_max_entries`, default 10,000) so the Map does not grow unbounded under key rotation (IPv6 pools, rotating proxies, rotating tokens). When the Map size exceeds the cap and a new key would be inserted, the limiter SHALL evict idle/stale keys — keys whose `number[]` is empty after the active-window filter (no in-window activity) — before inserting the new key. If all keys have active windows (genuine overload), the oldest key SHALL be evicted to bound memory. The eviction SHALL run only on overflow (the hot path is O(1) when the Map is within bounds), amortizing the sweep cost.

#### Scenario: Map is bounded under key rotation
- **WHEN** the number of distinct client identities (IPs or token hashes) exceeds `rate_limit_map_max_entries` over time
- **THEN** the Map size SHALL NOT exceed `rate_limit_map_max_entries` (idle/stale keys are evicted on overflow), so the process memory is bounded regardless of key churn

#### Scenario: Idle keys evicted before active keys
- **WHEN** the Map is at cap and a new key arrives and some keys have empty active windows (no in-window activity)
- **THEN** the limiter SHALL evict the idle keys first (their windows have expired), preserving the keys with active in-window traffic

#### Scenario: Hot path is O(1) when in-bounds
- **WHEN** the Map size is below `rate_limit_map_max_entries`
- **THEN** the `check()` SHALL NOT perform an eviction sweep (the sweep runs only on overflow), so the common-case per-request cost is unchanged

#### Scenario: All-active overflow evicts the oldest key
- **WHEN** the Map is at cap, all keys have active in-window traffic, and a new key arrives
- **THEN** the limiter SHALL evict the oldest key (by first timestamp) to bound memory, accepting that an overloaded state drops the oldest budget rather than growing unbounded
