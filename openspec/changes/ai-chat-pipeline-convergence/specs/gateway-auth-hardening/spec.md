## ADDED Requirements

### Requirement: The web ai-chat per-user limiter SHALL use the shared bounded-limiter primitive

The web `ai-chat` surface (`src/routes/ai-chat.ts`) replaces its private,
unbounded `userRateWindows` (`Map<string, number[]>`) limiter with an instance
of the shared `createIpRateLimiter` primitive (`src/rate-limit.ts:56`),
instantiated at `ai-chat.ts:841`, keyed on the extracted `x-user-id` session
identity. The ai-chat limiter SHALL apply the shared bounded-eviction
`maxEntries` guard (threaded from `config.rateLimitMapMaxEntries`) so the
per-user window Map gains the same memory bound the gateway per-token limiter
has — the previously-unbounded ai-chat Map was the last limiter in the gateway
without eviction. The ai-chat limiter SHALL remain a **distinct instance** from
the gateway per-token limiter: the two use different keys (`x-user-id` vs
auth-token hash), different budgets (the ai-chat 30 RPM / 60s window is
preserved), and different auth models (per-user session identity vs shared
gateway token), so they SHALL NOT share a budget or a Map. The 429 response body
(including `retryAfterSeconds` inside the `error` object) and the rate-limit
audit-event outcome SHALL be unchanged.

#### Scenario: ai-chat limiter uses the shared primitive with bounded eviction
- **WHEN** the number of distinct `x-user-id` identities exceeds `config.rateLimitMapMaxEntries` over time
- **THEN** the ai-chat per-user window Map SHALL NOT grow unbounded; idle/stale user keys (empty in-window arrays) SHALL be evicted on overflow before the oldest active key, via the shared `createIpRateLimiter` eviction logic

#### Scenario: ai-chat limiter budget and window are preserved
- **WHEN** a user exceeds the ai-chat request quota
- **THEN** the limiter SHALL return 429 with the legacy `RATE_LIMITED` body carrying `retryAfterSeconds`, the 30 RPM / 60-second-window budget SHALL be unchanged, and a `rate_limited` audit event SHALL be recorded (unchanged)

#### Scenario: ai-chat limiter stays independent of the gateway per-token limiter
- **WHEN** a request is made to the web `ai-chat` surface
- **THEN** the ai-chat `x-user-id` limiter SHALL apply independently of the gateway per-token limiter — the two SHALL be separate `createIpRateLimiter` instances with separate windows Maps, distinct keys, and distinct budgets; the ai-chat limiter SHALL NOT coordinate with or consume the gateway limiter's budget
