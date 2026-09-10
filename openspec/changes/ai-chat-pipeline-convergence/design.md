# Design — ai-chat-pipeline-convergence

> **Status: IMPLEMENTED.** All four convergence decisions below are already
> applied in the codebase (commits `82663f6`–`c08b031` on `develop`). This
> design has been updated to describe the **current** (implemented) state
> rather than the planned state. Line references point to the current tree.

## Context

`src/routes/ai-chat.ts` (1,820 lines) is the request handler for the web AI chat
API (`/api/ai-chat/*`). It was a parallel request pipeline that did not import
`request-pipeline.ts`, `error-senders.ts`, or `rate-limit.ts`. Four concerns
were duplicated:

1. **Error sending** — `AiChatRouteError` (re-homed to `src/errors.ts:91` as a
   `GatewayError` subclass) + private `sendRouteError` (deleted), separate from
   the unified `RouteError` / `GatewayError` (`src/errors.ts`) and
   `sendRouteError(reply, error, log, format, requestId)`
   (`src/routes/error-senders.ts:419`).
2. **Retry** — `callChatCompletionsWithRetry` (deleted, ~140 lines,
   `MAX_TRANSIENT_RETRIES = 2`); client constructed with `maxRetries: 0`
   (`ai-chat.ts:868`). Replaced by `performUpstreamCall` (`ai-chat.ts:603`)
   with per-call `PerRequestOptions.maxRetries: AI_CHAT_MAX_RETRIES` (= 2,
   `ai-chat.ts:46`).
3. **Model resolution** — `resolveModel` (`ai-chat.ts:408`) with session-aware
   precedence, now delegating neutral lookups to `filterActiveModels`
   (`ai-chat.ts:420`) and `findConfiguredModel` (`ai-chat.ts:441`) from
   `src/routes/model-resolution.ts`.
4. **Rate limiting** — unbounded `userRateWindows` (deleted, 30 RPM), replaced
   by bounded `createIpRateLimiter` (`ai-chat.ts:841`) from `src/rate-limit.ts:56`.

This change is a **behavior-preserving partial migration (v1)**: ai-chat adopts
the four shared primitives while keeping session persistence, audit events,
buffered SSE, and multimodal handling in place. Full pipeline adoption (hooks
for session/audit/buffered-stream) is deferred to v2.

### Relevant existing structure (verified at current tree)

- `ChatCompletionsClient.createCompletion` / `createCompletionStream`
  (`src/upstream/chat-completions-client.ts`) **already** consult the per-model
  circuit breaker via `withCircuitBreaker(...)` on every call, and **already**
  thread per-call `maxRetries` through `resolveRequestOptions`
  (`options?.maxRetries ?? instanceMaxRetries`). `performUpstreamCall`
  (`ai-chat.ts:603`) now calls these directly with
  `PerRequestOptions.maxRetries: AI_CHAT_MAX_RETRIES`, so the breaker is the
  primary short-circuit boundary (no hand-rolled loop wrapping it).
- The client constructor accepts `circuitBreakerFailureThreshold` /
  `circuitBreakerCooldownMs` (`ai-chat.ts:869-870` passes
  `config.circuitBreakerFailureThreshold` / `config.circuitBreakerCooldownMs`).
- Shared `model-resolution.ts` exports `filterActiveModels` (`model-resolution.ts:45`),
  `findConfiguredModel` (`model-resolution.ts:24`), `findChain`
  (`model-resolution.ts:35`), and `ensureModelRuntimeReady`
  (`model-resolution.ts:58`, via an `errorFactory` so each surface throws its
  own error class). ai-chat uses `filterActiveModels` (`ai-chat.ts:420`),
  `findConfiguredModel` (`ai-chat.ts:441`), and `ensureModelRuntimeReady`
  (`ai-chat.ts:822-829`, wrapping the shared primitive with an `AiChatRouteError`
  factory).
- Shared `createIpRateLimiter` (`src/rate-limit.ts:56`) implements the
  sliding-window algorithm + bounded `maxEntries` eviction + an exposed
  `windows` Map. ai-chat instantiates its own at `ai-chat.ts:841` and calls
  `rateLimiter.check()` at `ai-chat.ts:913`.
- Unified `sendRouteError` (`src/routes/error-senders.ts:419`) classifies once
  via `classifyError` and delegates to a `"gateway" | "anthropic" | "openai" |
  "ai-chat"` format builder (`formatAiChatError` at `error-senders.ts:362`).
- The existing ai-chat tests (`ai-chat-routes.test.ts`, `ai-chat-lifecycle.test.ts`,
  `web-ai-chat-*.test.ts`) assert `fetchMock` called **3×** and terminal
  `retryCount: 2` on transient failure, with `baseConfig()` setting
  `maxRetries: 0`. This is the load-bearing behavior-preservation constraint.
  All tests pass (76 test files, 1209 tests).

## Decision 1 — Convergence boundary: partial migration v1, full pipeline adoption deferred

**Decision: adopt the four shared primitives in ai-chat; keep session / audit /
buffered-stream / multimodal in ai-chat; do NOT run ai-chat through
`request-pipeline.ts`.**

### Rationale

- **Full adoption is a large surface change.** ai-chat's semantics are
  sessioned (persists to `ai_chat_sessions`/`ai_chat_messages`), audited
  (`ai_chat_audit_events`), buffered-stream (drains the upstream stream into a
  string via `drainSseStream`, parses, re-emits custom `started`/`delta`/
  `heartbeat`/`completed`/`error` SSE events), and multimodal. The inference
  pipeline proxies the upstream stream through a translator
  (`Readable.from(translators.streamFromCanonical(...))`). Running ai-chat
  through the pipeline would require pipeline hooks for session persistence,
  audit emission, and a buffered-stream mode flag — a multi-capability change
  with its own risk surface. The settled constraint (confirmed with the user in
  COM-546) is that the tractable v1 is the partial migration.
- **The four primitives are the maintainability debt.** Every pipeline fix
  (error category, capability gate, resilience knob) must be replicated in
  ai-chat because ai-chat duplicates exactly these four. Converging them
  removes the replication; the session/audit/buffered-stream specifics do not
  replicate a pipeline concern, so leaving them is not ongoing debt.
- **Non-goals are explicit.** Pipeline hooks for session/audit/buffered-stream
  are called out as v2. The seam where they would attach (a `beforeUpstream` /
  `afterUpstream` hook pair, or a buffered-stream mode flag) is noted but not
  designed here.

### What moves / what stays

- **Moves:** error sending (→ unified `"ai-chat"` format), rate limiting
  (→ shared `createIpRateLimiter`), retry + breaker (→ SDK `maxRetries` + the
  breaker already in the client), model-resolution lookup (→ shared
  `model-resolution.ts` primitives).
- **Stays:** session persistence, audit events, buffered SSE drain + re-emit,
  multimodal attachment handling, the session-precedence ordering inside
  `resolveModel`, the `AiChatRouteError` class (re-homed to `src/errors.ts:91`
  as the typed thrown error the format builder maps), `parseUpstreamError`
  (`ai-chat.ts:262`), `isTransientUpstreamStatus` (`ai-chat.ts:249`) and
  `classifyNetworkFailure` (`ai-chat.ts:302`) retained as classification
  helpers consumed by `parseUpstreamError` and `performUpstreamCall`.

## Decision 2 — Error sender: a new `"ai-chat"` format builder; `AiChatRouteError` re-homed as a `GatewayError` subclass + classified by a dedicated `instanceof` branch

**Decision: add `"ai-chat"` to `ErrorFormat` (`error-senders.ts:28`); add a
`formatAiChatError` builder (`error-senders.ts:362`) that emits the exact legacy
`{ error: { code, message, retryable, requestId, retryCount, errorClass } }`
body; re-home `AiChatRouteError` to `src/errors.ts:91` as a `GatewayError`
subclass (for hierarchy consistency + to break the import cycle);
classification is performed by a **dedicated `instanceof AiChatRouteError`
branch in `classifyError`** (`error-senders.ts:155`, NOT by the re-parenting
alone — see below); ai-chat's private `sendRouteError` (deleted) is replaced by
the unified `sendRouteError(reply, error, log, "ai-chat", requestId)`
(`error-senders.ts:419`).**

### Rationale — why a new format, not a mapping to an existing one

The three existing format builders (`formatGatewayError` at `error-senders.ts:249`,
`formatAnthropicError` at `error-senders.ts:289`, `formatOpenAiError` at
`error-senders.ts:320`) produce bodies with materially different shapes
(`{ error: "..." }` / `{ type: "error", error: { type, message } }`). None
matches ai-chat's legacy `{ error: { code, message, retryable, requestId,
retryCount, errorClass } }` envelope, which the web frontend parses
field-by-field (`code`, `retryable`, `retryCount`, `errorClass` are consumed for
retry UX and telemetry). Mapping `AiChatRouteError` into an existing builder
would change the body shape and break the frontend. A dedicated `"ai-chat"`
builder is the minimal, behavior-preserving path — the same approach
`error-senders.ts` already takes (one builder per surface).

### Rationale — re-parenting is for hierarchy consistency; a dedicated branch does the classification

`classifyError` (`error-senders.ts:85`) dispatches on explicit `instanceof`
targets in order: `UpstreamHttpError` → `UpstreamCircuitOpenError` →
`ChainInactiveError` → `ChainExhaustedError` → `ChainBudgetExceededError` →
`AiChatRouteError` → `RouteError` → unknown-500 fallback. It NEVER matches
`GatewayError` directly (`RouteError extends GatewayError` but is matched by
its own explicit branch at `error-senders.ts:172`, not by a `GatewayError`
check). So:

- **Re-parenting `AiChatRouteError` to `GatewayError` does NOT, by itself, cause
  `classifyError` to recognize it.** Without a dedicated branch, a re-parented
  `AiChatRouteError` falls through to the unknown-500 fallback — exactly the
  collapse Decision 2 warns about. The re-parenting is for **hierarchy /
  place-in-tree consistency only** (so future code that does
  `instanceof GatewayError` to mean "a route error" does not miss
  `AiChatRouteError`, and so the class lives alongside `RouteError` /
  `UpstreamCircuitOpenError`).
- **The classification is performed by a dedicated `instanceof AiChatRouteError`
  branch in `classifyError`** (`error-senders.ts:155`, placed BEFORE the
  `RouteError` branch at `error-senders.ts:172`), producing an `ai-chat-route`
  category that carries the error's `code`/`message`/`retryable`/`retryCount`/
  `errorClass` (and `retryAfterSeconds` for the 429 case). This is the mechanism
  that makes the `"ai-chat"` builder receive the right category; the
  re-parenting is not the mechanism.
- **`instanceof GatewayError` must NOT match `UpstreamHttpError` /
  `UpstreamTimeoutError`** (intentionally, per `errors.ts:10-14`), so an ai-chat
  upstream error thrown by the client as an `UpstreamHttpError` is still
  classified as `upstream` — correct, and unaffected by re-parenting
  `AiChatRouteError`.

The re-home (to `src/errors.ts`) avoids a circular import: `error-senders.ts`
already imports from `errors.ts` and `chat-completions-client.ts`; importing
`AiChatRouteError` from `ai-chat.ts` would create a cycle (`ai-chat.ts` →
`error-senders.ts` → `ai-chat.ts`). Re-homing `AiChatRouteError` to
`src/errors.ts:91` (alongside `RouteError` / `UpstreamCircuitOpenError`) is the
natural home — it is a route error class.

### Rationale — preserving the 429 `retryAfterSeconds` round-trip through the unified sender

The unified `sendRouteError` resets `reply.type("application/json; charset=utf-8")`
before sending (`error-senders.ts:430`) — strictly safer than the private sender
(which never set `text/event-stream` before an error, so it was not a problem,
but the unified reset matches the inference surfaces).

The 429 rate-limit response carries `retryAfterSeconds` **inside** the `error`
object (not as a header) today (`ai-chat.ts:929-940`). To route the 429 through
the unified sender without changing the body, the `"ai-chat"` builder reads
`retryAfterSeconds` off the error — but `AiChatRouteError`'s constructor options
(and `GatewayError`'s) had no `retryAfterSeconds` field originally.

**Resolution (implemented):** a `retryAfterSeconds?: number` field was added to
`AiChatRouteError` (`errors.ts:95`). The rate-limit branch throws an
`AiChatRouteError(429, "RATE_LIMITED", localizedMessage("RATE_LIMITED"),
{ retryable: true, retryCount: 0, errorClass: "RATE_LIMITED", retryAfterSeconds })`
(`ai-chat.ts:929-939`) rather than inline-sending, and `formatAiChatError`
includes `retryAfterSeconds` ONLY when the error carries it (so non-429 bodies
stay byte-identical — no extra key appears on 401/403/400/503/etc. bodies).
This makes the 429 a first-class unified-sender path (no divergent inline send)
while preserving the exact body. The `Retry-After` header behavior of the
unified sender (set on the `circuit-open` category at `error-senders.ts:437-439`)
is additive — ai-chat's 429 today uses the in-body field, not the header, and
that is preserved; the circuit-open 503 gains the header (an additive
improvement, surfacing the breaker cooldown).

### Where the wiring lands

- `src/errors.ts` — `AiChatRouteError` re-homed here (`errors.ts:91`), extends
  `GatewayError`, preserving its `(statusCode, code, message, options?)`
  constructor and fields, with a `retryAfterSeconds?: number` field
  (`errors.ts:95`) so the 429 rate-limit response can carry it through the
  unified sender.
- `src/routes/error-senders.ts` — `ErrorFormat` gains `"ai-chat"`
  (`error-senders.ts:28`); `formatAiChatError(info, requestId)` added at
  `error-senders.ts:362`; `classifyError` gained a dedicated `instanceof
  AiChatRouteError` branch at `error-senders.ts:155` (BEFORE the `RouteError`
  branch at `error-senders.ts:172`) producing an `ai-chat-route` category
  carrying the error's `code`/`message`/`retryable`/`retryCount`/`errorClass`
  (and `retryAfterSeconds` when present). `formatAiChatError` includes
  `retryAfterSeconds` ONLY when the category carries it (`error-senders.ts:374-376`).
- `src/routes/ai-chat.ts` — the private `sendRouteError` (deleted) replaced by
  `sendRouteError(reply, error, request.log, "ai-chat", requestId)`; the 429
  rate-limit branch (`ai-chat.ts:929-940`) throws an `AiChatRouteError(429,
  "RATE_LIMITED", ..., { retryable: true, retryCount: 0, errorClass:
  "RATE_LIMITED", retryAfterSeconds })` and routes it through the unified sender.
  The SSE `error` event payload (`toSseErrorPayload`, `ai-chat.ts:775`) remains
  byte-identical (it is consumed by the frontend's stream parser).

## Decision 3 — Rate limiter: shared `createIpRateLimiter` instance keyed on `x-user-id`, distinct from the gateway per-token limiter

**Decision: ai-chat instantiates its own `createIpRateLimiter({ windowMs: 60_000,
maxRequests: 30, maxEntries: config.rateLimitMapMaxEntries })` (`ai-chat.ts:841`)
scoped to the route plugin, keyed on `extractUserId(request)` (`x-user-id`).
`userRateWindows` and `enforceRateLimit` are retired. The ai-chat limiter is a
separate instance from the gateway per-token limiter.**

### Rationale — shared primitive, distinct instance

- **Why the shared primitive.** `createIpRateLimiter` (`src/rate-limit.ts:56`)
  implements the exact sliding-window algorithm ai-chat's `enforceRateLimit`
  hand-rolled (`Map<string, number[]>`, filter-to-window, count-against-cap,
  `Retry-After` from oldest in-window timestamp). The shared version also has
  bounded `maxEntries` eviction and an exposed `windows` Map for test assertions.
  ai-chat's copy was a strict subset (no eviction). Adopting the shared primitive
  removes the duplication AND gives ai-chat the eviction bound — the last
  unbounded limiter in the gateway.
- **Why a distinct instance, not the gateway limiter.** The gateway limiter is
  keyed on the auth-token hash (`src/app.ts`) and applies to the POST data
  endpoints via a global `onRequest` hook. ai-chat is keyed on `x-user-id`
  (the session identity), has a different budget (30 RPM vs the gateway's
  `rate_limit_rpm` default 60), and serves a different surface (web chat vs API
  proxy). The `gateway-auth-hardening` spec explicitly mandates these stay
  separate ("distinct surface, distinct budget intent, distinct auth model").
  The decision is to share the **implementation** (one `createIpRateLimiter`
  factory) but not the **instance** (two `IpRateLimiter` objects, two `windows`
  Maps).
- **Why `maxEntries` is applied.** ai-chat's `userRateWindows` was keyed on
  `x-user-id`. Under session churn (many distinct users over time, e.g. a public
  deployment), the Map grows unbounded for the process lifetime. The shared
  eviction (sweep idle keys on overflow, then evict oldest) bounds it to
  `config.rateLimitMapMaxEntries`. This is a strict improvement with no behavior
  change for in-bounds traffic (the hot path is O(1)).

### Preserving the 429 response and audit event

The 429 body today (`ai-chat.ts:929-940`):
`{ error: { code: "RATE_LIMITED", message, retryable: true, requestId, retryCount: 0,
errorClass: "RATE_LIMITED", retryAfterSeconds } }`. After adoption, the limiter's
`check()` returns `{ limited, retryAfterSeconds }`; ai-chat keeps the
`rate_limited` audit event and the response body. The response is sent via the
unified `sendRouteError` with the `"ai-chat"` format (Decision 2), so the body
shape is preserved by the builder. The `rate_limited` audit outcome is unchanged.

## Decision 4 — Retry retirement: surface-owned per-call `maxRetries` + SDK retry + circuit breaker; the load-bearing budget reconciliation

**Decision: retire `callChatCompletionsWithRetry`; ai-chat calls
`client.createCompletion` / `createCompletionStream` directly (via
`performUpstreamCall` at `ai-chat.ts:603`) with a surface-owned
`PerRequestOptions.maxRetries: AI_CHAT_MAX_RETRIES` (= 2, NOT
`ctx.config.maxRetries`) to preserve the current observable budget of 3 attempts
/ `retryCount: 2`; rely on the SDK's transient retry + the circuit breaker
already in the client.**

### Rationale — retiring the loop

The hand-rolled loop duplicated the SDK's transient classification + backoff.
The SDK (OpenAI) retries on 408/409/429/5xx and connection errors with
exponential backoff + jitter; the hand-rolled loop's
`isTransientUpstreamStatus` (429/500/502/503/504/408) and
`classifyNetworkFailure` (AbortError→408, else 503) mirror this. Retiring the
loop removes ~140 lines of duplicated resilience logic and makes the breaker
the primary short-circuit boundary (it was previously buried in the loop's
`catch`). This matches the resilience-hardening Decision 1 conclusion (per-call
`maxRetries`, no gateway-level wrapper) applied to ai-chat.

### Implementation reality — `isTransientUpstreamStatus` and `classifyNetworkFailure` are RETAINED

The original plan called for retiring `isTransientUpstreamStatus` and
`classifyNetworkFailure`. In the actual implementation, these functions are
**retained** because they serve as the single source of truth for:

- **Status→code→`retryable` mapping.** `parseUpstreamError` (`ai-chat.ts:262`)
  calls `isTransientUpstreamStatus` (`ai-chat.ts:265`) to derive the default
  `retryable` flag. The mapping table (401→UNAUTHORIZED, 403→FORBIDDEN,
  429→RATE_LIMITED, 400/422→VALIDATION_ERROR, 408→UPSTREAM_TIMEOUT,
  5xx→UPSTREAM_UNAVAILABLE) is load-bearing and reproduced from this single
  source by the `"ai-chat"` format builder.
- **Connection-failure classification.** `performUpstreamCall`
  (`ai-chat.ts:702,724`) calls `classifyNetworkFailure` to map SDK
  `APIConnectionError`/`APIConnectionTimeoutError` to the legacy 503
  UPSTREAM_UNAVAILABLE taxonomy.
- **`retryCount` derivation.** `performUpstreamCall` (`ai-chat.ts:699`) calls
  `isTransientUpstreamStatus(error.statusCode)` to determine whether a terminal
  failure is a transient exhaustion (→ `retryCount = AI_CHAT_MAX_RETRIES`) or a
  non-retried 4xx (→ `retryCount = 0`).

Retiring these functions would require duplicating their logic inline in
`performUpstreamCall` and `parseUpstreamError`, which would fragment the
mapping across two sites. The implemented decision is to keep them as shared
classification helpers within ai-chat — the hand-rolled *retry loop* is retired
(the duplication concern), but the *classification functions* are retained (they
are not duplication; they are the ai-chat surface's own mapping consumed by
`performUpstreamCall` and the `"ai-chat"` format builder).

### The load-bearing reconciliation — preserving 3 attempts / `retryCount: 2`

This is the central behavior-preservation decision. The existing tests
(`ai-chat-routes.test.ts`) assert:

- `fetchMock` called **3 times** for a single user message that fails transiently
  (e.g. repeated 503, repeated network failure, repeated timeout).
- Terminal `retryCount: 2`, `errorClass: "UPSTREAM_UNAVAILABLE"`, `retryable: true`.
- `baseConfig()` sets `maxRetries: 0`.

With the loop retired and retry delegated to the SDK keyed on
`ctx.config.maxRetries`, `maxRetries: 0` would produce **1 attempt** and break
the gate. The reconciliation options:

- **(a) Ai-chat threads a dedicated per-call `maxRetries: AI_CHAT_MAX_RETRIES`
  (= 2) as `PerRequestOptions.maxRetries`, independent of
  `ctx.config.maxRetries`.** Preserves 3 attempts (1 + 2) regardless of the
  gateway `max_retries` config. **This is the implemented choice.**
  `performUpstreamCall` passes `{ timeoutMs, maxRetries: AI_CHAT_MAX_RETRIES,
  signal }` as `PerRequestOptions` (`ai-chat.ts:652-656`). The `retryCount` in
  audit telemetry is derived from the `try/catch` in `performUpstreamCall`
  (`ai-chat.ts:674-730`). `retryCount` is NOT observable on the thrown error
  anywhere, so the `try/catch` observation wrapper is the SOLE mechanism. The
  downside is that ai-chat's retry budget is NOT the gateway `max_retries` knob
  — but that is already true today (the hand-rolled loop ignored
  `ctx.config.maxRetries`), so (a) preserves the status quo rather than
  introducing divergence.
- **(b) Reconcile `baseConfig()` in the tests to `maxRetries: 2` and have
  ai-chat thread `ctx.config.maxRetries`.** Unifies the retry knob but changes
  the test config and makes the ai-chat observable budget depend on the gateway
  default (`max_retries` defaults to 0 → ai-chat would NOT retry unless an
  operator sets it → a behavior regression for the default deployment).

**Decision: (a).** `performUpstreamCall` threads `PerRequestOptions.maxRetries:
AI_CHAT_MAX_RETRIES` (= 2, preserving `MAX_TRANSIENT_RETRIES`), documented as
the ai-chat surface's owned retry budget. This is the minimal-diff,
behavior-preserving choice: the observable contract (3 attempts / `retryCount: 2`)
is preserved exactly, `baseConfig()` is unchanged, and the gateway `max_retries`
knob is untouched. The hand-rolled loop's transient classification (retry on
429/5xx/connection; do not retry on 4xx-other-than-429) is replaced by the SDK's
classification, which is a superset (the SDK also retries 408/409 and uses
backoff+jitter). The only observable difference is that the SDK retries with
exponential backoff + jitter (the hand-rolled loop had no backoff between
attempts) — an additive resilience improvement, not a regression.

**`retryCount` derivation (the SOLE mechanism, not a fallback).** The
audit event's `retryCount` MUST be preserved at `2` on terminal transient
failure. **`retryCount` is not observable on the thrown error anywhere in the
SDK/transport stack:** the OpenAI SDK's `APIError` has no retry-count field
(only the outbound `X-Stainless-Retry-Count` request header); the gateway's
`createUpstreamErrorMapper` drops it; `UpstreamHttpError` carries only
`statusCode`/`statusText`/`body`; `withCircuitBreaker` does not annotate it.
After retiring the loop, the `try/catch` inside `performUpstreamCall`
(`ai-chat.ts:674-730`) is the ONLY place that can count attempts. The
deterministic contract: a transient terminal failure carries `retryCount =
AI_CHAT_MAX_RETRIES` (= 2) (derived via `isTransientUpstreamStatus(error.statusCode)`
at `ai-chat.ts:699`); `retryCount = 0` on non-retried failures
(4xx-other-than-429, 504 timeout pass-through, circuit-open at
`ai-chat.ts:681`). This matches the existing test assertions exactly
(`retryCount: 2` on repeated 503/network/timeout).

### Timeout pass-through preserved

ai-chat's timeout pass-through (an initial-fetch `UpstreamTimeoutError(504)`
surfaces as 504, no retry) is preserved: with the loop retired, the 504 raised
inside the client propagates to `performUpstreamCall`'s catch as an
`UpstreamHttpError`, returned (not thrown) at `ai-chat.ts:713-719` so the
route's existing `parseUpstreamError` handling builds the terminal envelope.
The SDK does not retry a 504 surfaced by the gateway's own watchdog (the SDK
retries only on transient HTTP status codes and connection errors it observes
from the upstream; a watchdog 504 is raised by `createSseReadableStream` AFTER
the SDK call resolves/throws, so the SDK's retry budget is not consumed by it).
This matches the existing `upstream-resilience` "Web ai-chat timeout
pass-through" scenario.

### Where the wiring lands

- `src/routes/ai-chat.ts` — `callChatCompletionsWithRetry` deleted; replaced by
  `performUpstreamCall` (`ai-chat.ts:603-731`); **KEPT `isTransientUpstreamStatus`**
  (`ai-chat.ts:249`), **KEPT `classifyNetworkFailure`** (`ai-chat.ts:302`),
  **KEPT `parseUpstreamError`** (`ai-chat.ts:262`) as classification helpers;
  the two call sites (non-stream at `ai-chat.ts:1054`, stream at
  `ai-chat.ts:1208`) now call `performUpstreamCall` with
  `{ timeoutMs, maxRetries: AI_CHAT_MAX_RETRIES, signal }`;
  `MAX_TRANSIENT_RETRIES` renamed `AI_CHAT_MAX_RETRIES` (`ai-chat.ts:46`, value 2).

### `parseUpstreamError` mapping table (load-bearing, reproduce verbatim)

`parseUpstreamError` (`ai-chat.ts:262-300`) maps an upstream
`UpstreamHttpError`'s `statusCode` + `body` into an `AiChatRouteError`. The
mapping table AND the message-extraction eligibility are load-bearing — this is
the one place a behavior-preserving migration silently regresses if the
`"ai-chat"` builder / `classifyError` branch "rationalizes" the mapping. The
exact contract the builder MUST reproduce:

| Upstream status | `code` | `retryable` | Message source |
|---|---|---|---|
| 401 | `UNAUTHORIZED` | `false` | localized message (early-return — NO payload extraction) |
| 403 | `FORBIDDEN` | `false` | localized message (early-return — NO payload extraction) |
| 429 | `RATE_LIMITED` | `true` | localized message (early-return — NO payload extraction) |
| 400, 422 | `VALIDATION_ERROR` | `false` | upstream `body.error.message` / `body.error` string if present, else localized |
| 408 | `UPSTREAM_TIMEOUT` | `true` (`isTransientUpstreamStatus`) | upstream `body.error.message` / `body.error` string if present, else localized |
| 500, 502, 503, 504 (and other transient) | `UPSTREAM_UNAVAILABLE` | `true` (`isTransientUpstreamStatus`) | upstream `body.error.message` / `body.error` string if present, else localized |
| other (e.g. 404, 405, 409, 451) | `UPSTREAM_UNAVAILABLE` | `false` (`isTransientUpstreamStatus` returns false) | upstream `body.error.message` / `body.error` string if present, else localized |

**Key asymmetries the builder MUST preserve:**

- The 401/403/429 branches **return early** and NEVER reach the payload-extraction
  block — they ALWAYS use the localized message (`LOCALIZED_MESSAGES[...]`),
  ignoring any upstream `body.error.message`. The builder's `ai-chat-route`
  category for these codes MUST NOT honor the upstream message.
- The 400/422/408/default branches DO honor the upstream JSON message: they parse
  the payload, and if `body.error.message` is a string (or `body.error` is a
  string), that becomes the `message`; otherwise the localized message is used.
  Non-JSON payloads fall back to the localized message (the `catch` keeps the
  generic message). The builder MUST preserve this extraction.
- `retryable` defaults to `isTransientUpstreamStatus(statusCode)` (true for
  408/429/500/502/503/504), then overridden per-branch: 401/403/429 set it
  explicitly (false/false/true respectively); 400/422 force `false`; 408 keeps
  the transient default (`true`); default keeps the transient default.
- `errorClass` is always set to `code` (the branch's code), via the
  `{ retryable, errorClass: code }` options — EXCEPT the 401/403/429
  early-returns, which use the `boolean` overload (`errorClass` defaults to
  `code`). The observable `errorClass === code` invariant holds for all paths.

The status→code→`retryable` table and the extraction-eligibility (which paths
honor the upstream message vs. the localized message) are normative — see the
`web-ai-chat-production` "Unified error sender preserves the ai-chat body shape"
scenario. `parseUpstreamError` is RETAINED (not deleted) and consumed by the
builder so the mapping is reproduced from a single source of truth.

## Decision 5 — Model resolution: delegate neutral lookup to shared primitives, keep the session-precedence wrapper

**Decision: ai-chat's `resolveModel` (`ai-chat.ts:408`) keeps the
session-precedence ordering but delegates `filterActiveModels` (`ai-chat.ts:420`,
already shared) and `findConfiguredModel` (`ai-chat.ts:441`) to
`src/routes/model-resolution.ts`; the wrapper continues to throw
`AiChatRouteError` (503/400) via the same `errorFactory` pattern already used
by `ensureModelRuntimeReady` (`ai-chat.ts:822-829`).**

### Rationale

- **Why not a single shared `resolveModel`.** The two `resolveModel`s solve
  different problems: `request-pipeline.ts` resolves chain-vs-direct-model
  and throws `RouteError` 404 on a miss; ai-chat resolves an active model with
  session/client precedence and throws `AiChatRouteError` 503 (no configured
  model) / 400 (unroutable requested model). A single shared function returning
  one type cannot throw two different status codes for "unknown model." This is
  exactly the conclusion `model-resolution.ts` already documents in its header
  comment: the shared pieces are neutral lookup primitives that return
  `undefined` (no throw), and each surface keeps a thin wrapper. The decision is
  to complete that extraction: ai-chat's wrapper uses `filterActiveModels`
  (already shared) and `findConfiguredModel` (replacing the former inline
  `activeModels.find(...)` closure).
- **What moved.** The inline `findActive` closure was replaced by
  `findConfiguredModel(config, name)` (`ai-chat.ts:441`), wrapped in a
  `findRoutable` closure (`ai-chat.ts:437-446`) that gates on
  `matched.status !== "inactive"`. The active-set filter (`filterActiveModels`,
  `ai-chat.ts:420`) was already shared. The default→first-active fallback
  (`ai-chat.ts:461-463`) stays in the wrapper (it is session-precedence logic,
  not a neutral lookup).
- **What stays.** The session-precedence ordering (`sessionModel ?? clientModel
  ?? config.defaultModel`), the `{ model, stampedModel }` return shape, the
  `AiChatRouteError` throws (503/400), and the mid-session model-switch logic.
  These are session-specific and do not duplicate a pipeline concern.

### Behavior preserved

The resolution semantics (`existing session model wins unless client sends a
differing model; new session prefers client model, then default, then first
active; unroutable requested model → 400; no configured/active model → 503`)
are unchanged. The `stampedModel` (the resolved model's `name`) and the image
capability gate are unchanged. The `ensureModelRuntimeReady` wrapper
(`ai-chat.ts:822-829`) delegates via `errorFactory` and is untouched.

## Decision 6 — Pipeline hooks (session/audit/buffered-stream) are explicit non-goals (v2)

**Decision: this change does NOT design pipeline hooks for session persistence,
audit emission, or buffered-stream mode. They stay in ai-chat. The seam where
v2 hooks would attach is noted but not specified.**

### Rationale

- **Out of scope for v1.** The settled constraint (COM-546) is that a
  behavior-preserving partial migration is the tractable v1. Pipeline hooks
  are a separate, larger design (hook lifecycle: `beforeUpstream` for session
  touch + user-message insert, `afterUpstream` for assistant-message insert +
  audit, a buffered-stream mode flag so the pipeline drains and re-emits
  custom SSE events). Designing them here would balloon the change and couple
  the convergence to a pipeline-API redesign.
- **The seam is noted.** If a v2 proposes hooks, the attachment points are:
  session touch/insert, user-message insert, the upstream call sites
  (`performUpstreamCall` at `ai-chat.ts:603`), the assistant-message insert +
  audit, and the buffered SSE re-emit. A pipeline hook pair
  (`beforeUpstream`/`afterUpstream`) with a buffered-stream mode would let
  ai-chat run through `request-pipeline.ts` — but that is v2's design.
- **Non-goals.** Full pipeline adoption; unifying ai-chat's per-user limiter
  with the gateway per-token limiter; changing the ai-chat error body shape;
  touching `responses.ts` or the three inference-surface handlers; per-direct-model
  retry override on the ai-chat path; circuit-breaker state persistence.
