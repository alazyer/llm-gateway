## MODIFIED Requirements

### Requirement: Web AI Chat SHALL enforce rate limiting and bounded retry

The system SHALL apply per-user rate limiting and SHALL retry only transient upstream/network failures within a bounded attempt count.

**Convergence:** the per-user rate limiter SHALL be an instance of the shared
`createIpRateLimiter` primitive (`src/rate-limit.ts`), keyed on the extracted
`x-user-id` session identity (NOT the gateway auth token — ai-chat's auth model
is per-user and SHALL remain independent of the gateway per-token limiter). The
limiter SHALL apply the shared bounded-eviction `maxEntries` guard (threaded from
`config.rateLimitMapMaxEntries`) so the previously-unbounded per-user window Map
gains a memory bound under `x-user-id` churn. The 30 RPM cap and 60-second
window are preserved.

The bounded retry SHALL be delegated to the upstream SDK's built-in transient
retry (via a per-call `PerRequestOptions.maxRetries` equal to the surface-owned
`AI_CHAT_MAX_RETRIES` = 2, NOT `ctx.config.maxRetries`) plus the per-model
circuit breaker already consulted inside `ChatCompletionsClient.createCompletion`
/ `createCompletionStream`. The hand-rolled `callChatCompletionsWithRetry` loop
and its private transient classifiers (`isTransientUpstreamStatus`,
`classifyNetworkFailure`) SHALL be retired. The observable retry budget (number
of upstream attempts before a terminal failure) SHALL be preserved at its current
value (1 initial attempt + `AI_CHAT_MAX_RETRIES`, i.e. 3 total attempts /
`retryCount: 2` on terminal failure); the surface-owned budget mechanism is
normative in the `upstream-resilience` change for this capability. `retryCount`
and `errorClass` SHALL continue to be emitted in audit telemetry, with
`retryCount` derived from a surface-owned observation wrapper (see
`upstream-resilience` — `retryCount` is not observable on the thrown error).

#### Scenario: User exceeds rate limit
- **WHEN** a user exceeds configured request quota
- **THEN** the system SHALL return typed error `RATE_LIMITED`
- **AND** response SHALL provide enough metadata for client cooldown behavior

#### Scenario: Transient upstream failure recovers via retry
- **WHEN** an upstream transient error occurs before retry limit
- **THEN** the system SHALL retry within configured bounds
- **AND** successful completion SHALL be returned if a retry succeeds
- **AND** retry count SHALL be emitted in telemetry

#### Scenario: Per-user limiter uses the shared bounded primitive
- **WHEN** the number of distinct `x-user-id` identities exceeds the shared limiter's `maxEntries` over time
- **THEN** the per-user window Map SHALL NOT grow unbounded (idle/stale user keys are evicted on overflow via the shared `createIpRateLimiter` eviction), preserving the gateway's memory-bound discipline on the ai-chat surface

#### Scenario: ai-chat limiter stays independent of the gateway per-token limiter
- **WHEN** a request is made to the web `ai-chat` surface
- **THEN** the ai-chat per-user (`x-user-id`) limiter SHALL apply independently and SHALL NOT coordinate with, or share a budget with, the gateway per-token limiter (distinct surface, distinct auth model) — the two limiters share the same bounded-limiter implementation but use distinct instances and keys

#### Scenario: Retry budget is preserved on terminal transient failure
- **WHEN** every retry attempt fails for a transient upstream/network error
- **THEN** the terminal failure SHALL carry `retryCount` equal to the number of retries performed (2, preserving the current observable budget)
- **AND** the upstream call count for a single user message SHALL be 3 (1 initial + 2 retries), preserving the current observable behavior

### Requirement: Web AI Chat SHALL provide typed failure classification and graceful degradation

The system SHALL classify failures into typed error categories and SHALL provide recoverable UX behavior for interruption and upstream failures.

**Convergence:** error responses SHALL be sent through the unified
`sendRouteError(reply, error, log, "ai-chat", requestId)` in
`src/routes/error-senders.ts` using the new `"ai-chat"` format builder. The
`"ai-chat"` format SHALL produce the exact legacy body shape
`{ error: { code, message, retryable, requestId, retryCount, errorClass } }`,
and the 429 rate-limit response SHALL continue to carry `retryAfterSeconds`
inside the `error` object. `AiChatRouteError` SHALL be re-homed to
`src/errors.ts` as a `GatewayError` subclass (for hierarchy/place-in-tree
consistency only, so future `instanceof GatewayError` checks do not miss it
and to break the `error-senders.ts → ai-chat.ts` import cycle); classification
SHALL be performed by a **dedicated `instanceof AiChatRouteError` branch in
`classifyError`** (placed BEFORE the `RouteError` branch), because
`classifyError` dispatches on explicit `instanceof` targets and never matches
`GatewayError` directly — re-parenting alone would NOT cause recognition
(without the dedicated branch, `AiChatRouteError` would fall through to the
unknown-500 fallback). The 429 rate-limit response SHALL route through the
unified sender by throwing an `AiChatRouteError(429, "RATE_LIMITED", ...,
{ retryable: true, retryAfterSeconds })` carrying `retryAfterSeconds` (a new
field on `AiChatRouteError`), and the `"ai-chat"` builder SHALL include
`retryAfterSeconds` ONLY when the error carries it (so non-429 bodies stay
byte-identical, with no extra key). No change to the JSON body shape the web
frontend consumes.

#### Scenario: Gateway unavailable
- **WHEN** upstream model route is unavailable
- **THEN** the system SHALL return/emit `UPSTREAM_UNAVAILABLE`
- **AND** user SHALL receive actionable retry guidance

#### Scenario: Mid-stream interruption
- **WHEN** stream begins and is interrupted before completion
- **THEN** terminal stream event SHALL be `error` with `retryable` indicator
- **AND** partial assistant content SHALL remain visible where available

#### Scenario: Unified error sender preserves the ai-chat body shape
- **WHEN** the ai-chat route returns an error via the unified `sendRouteError` with the `"ai-chat"` format
- **THEN** the response body SHALL be `{ error: { code, message, retryable, requestId, retryCount, errorClass } }` (the legacy shape)
- **AND** the HTTP status code SHALL match the error's `statusCode`
- **AND** the 429 rate-limit response SHALL additionally include `retryAfterSeconds` inside `error` (unchanged)

#### Scenario: Circuit-open surfaces as the ai-chat error envelope
- **WHEN** the per-model circuit breaker is open and short-circuits the ai-chat upstream call
- **THEN** the ai-chat format builder SHALL map the circuit-open condition into the legacy `{ error: { code, message, retryable, ... } }` envelope with an upstream-unavailable code and the HTTP status the breaker mandates (503), preserving the frontend's existing error handling for upstream-unavailable conditions

## ADDED Requirements

### Requirement: Web AI Chat SHALL reuse shared model-resolution primitives

The ai-chat model-resolution wrapper SHALL delegate the neutral lookup and
fallback pieces to the shared primitives in `src/routes/model-resolution.ts`
(`filterActiveModels`, `findConfiguredModel`), and SHALL continue to throw
`AiChatRouteError` (503 on no configured/active model, 400 on an unroutable
requested model) for surface-specific errors via the same `errorFactory` pattern
already used by `ensureModelRuntimeReady`. The session-precedence ordering
(existing session model vs. client model vs. `config.defaultModel` vs.
first-active) SHALL remain in ai-chat as the session-specific wrapper; only the
duplicated neutral lookup/fallback logic is removed. The resolved model's
`stampedModel` and the capability gate for image input SHALL be unchanged.

#### Scenario: Model resolution delegates lookup to the shared primitive
- **WHEN** the ai-chat route resolves a model for a message request
- **THEN** the active-model set SHALL be produced by the shared `filterActiveModels`, and a requested model name SHALL be matched via the shared `findConfiguredModel`
- **AND** the session-precedence ordering and the `{ model, stampedModel }` return shape SHALL be unchanged

#### Scenario: Unroutable model still surfaces as ai-chat VALIDATION_ERROR
- **WHEN** a client-supplied or session-stored model is not in the active set
- **THEN** the ai-chat wrapper SHALL throw `AiChatRouteError(400, "VALIDATION_ERROR", ...)` (unchanged status and code), delegating only the lookup — not the error — to the shared primitive
