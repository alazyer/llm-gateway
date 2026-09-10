# Proposal — ai-chat-pipeline-convergence

> **Status: IMPLEMENTED.** All four convergence changes below are already
> applied in the codebase (commits `82663f6`–`c08b031` on `develop`). This
> proposal has been updated to describe the **current** (implemented) state
> rather than the planned state. Line references point to the current tree.

## Why

`src/routes/ai-chat.ts` (1,820 lines) is the request handler for the web AI chat
API (`/api/ai-chat/*`). It was a **parallel** request pipeline: it did not
import `src/routes/request-pipeline.ts`, `src/routes/error-senders.ts`, or
`src/rate-limit.ts`, and it carried its own parallel ecosystem for four concerns
that the three inference surfaces (`/v1/responses`, `/v1/chat/completions`,
`/v1/messages`) already shared through unified modules. Every pipeline fix — a
new error category, a capability gate, a resilience knob — had to be manually
replicated in ai-chat, and the divergence produced latent gaps (no bounded
eviction, retry classification divergence). This was the single largest
maintainability debt in the codebase and the #1 improvement of
[COM-546](mention://issue/01a06e9e-8e94-7a37-8517-902414f13ae2).

### Former divergence (now resolved)

1. **Error class + sender.** ai-chat defined `AiChatRouteError`
   (`ai-chat.ts:14`, imported from `src/errors.ts:91`) and its own
   `sendRouteError` (deleted), separate from the unified `RouteError` /
   `GatewayError` (`src/errors.ts`) and the single
   `sendRouteError(reply, error, log, format, requestId)` in
   `src/routes/error-senders.ts:419` that classifies once and delegates to a
   `"gateway" | "anthropic" | "openai" | "ai-chat"` format builder. ai-chat's
   sender emitted a bespoke `{ error: { code, message, retryable, requestId,
   retryCount, errorClass } }` body shape that the web frontend depends on, so
   it was swapped for a dedicated `"ai-chat"` format builder
   (`formatAiChatError`, `error-senders.ts:362`) that preserves that exact
   body.

2. **Retry.** ai-chat carried a hand-rolled retry loop
   `callChatCompletionsWithRetry` (deleted, ~140 lines,
   `MAX_TRANSIENT_RETRIES = 2`) with its own transient classification
   (`isTransientUpstreamStatus`, `classifyNetworkFailure`,
   `parseUpstreamError`). The loop was retired and replaced by
   `performUpstreamCall` (`ai-chat.ts:603`), which calls
   `client.createCompletion` / `createCompletionStream` directly with a
   surface-owned `PerRequestOptions.maxRetries: AI_CHAT_MAX_RETRIES` (= 2,
   `ai-chat.ts:46`) and relies on the SDK retry + the per-model circuit
   breaker already wired inside `ChatCompletionsClient`. The
   `ChatCompletionsClient` constructor still passes `maxRetries: 0`
   (`ai-chat.ts:868`), but the per-call override on `PerRequestOptions` takes
   precedence (as `resolveRequestOptions` already honors
   `options?.maxRetries ?? instanceMaxRetries`).

3. **Model resolution.** ai-chat's `resolveModel` (`ai-chat.ts:408`) has
   session-aware precedence (existing session's stored model vs. client model
   vs. `config.defaultModel`), returning `{ model, stampedModel }` and
   throwing `AiChatRouteError` (503/400). It delegates the neutral lookup
   pieces to shared primitives: `filterActiveModels` (`ai-chat.ts:420`)
   and `findConfiguredModel` (`ai-chat.ts:441`) from
   `src/routes/model-resolution.ts`. The session-precedence ordering stays
   in ai-chat, and the `findRoutable` closure (`ai-chat.ts:437-446`) wraps
   the shared lookup with an active-set gate.

4. **Rate limiter.** ai-chat's unbounded in-memory limiter
   `userRateWindows` (deleted, `Map<string, number[]>`, 30 RPM) was replaced
   by a `createIpRateLimiter` instance (`ai-chat.ts:841`) from
   `src/rate-limit.ts:56`, keyed on the extracted `x-user-id`
   session identity. The shared limiter implements the same sliding-window
   algorithm plus a bounded-eviction `maxEntries` guard (threaded from
   `config.rateLimitMapMaxEntries`) and an exposed `windows` Map for test
   assertions. The 30 RPM window (`RATE_LIMIT_MAX_REQUESTS`) and 60s window
   (`RATE_LIMIT_WINDOW_MS`) are preserved.

### Why a partial migration (v1), not a full pipeline adoption

ai-chat has fundamentally different semantics from the three inference surfaces
(settled with the user in [COM-546](mention://issue/01a06e9e-8e94-7a37-8517-902414f13ae2)):

- It is **sessioned** — it persists messages to `ai_chat_sessions` /
  `ai_chat_messages` and restores history.
- It writes **audit events** to `ai_chat_audit_events` on every action.
- It uses **buffered/streamed SSE** — it drains the full upstream stream into a
  string (`drainSseStream`), parses it, then re-emits custom SSE events
  (`started` / `delta` / `heartbeat` / `completed` / `error`), rather than
  piping the upstream stream through a translator as `request-pipeline.ts` does.
- It accepts **multimodal image attachments** with a capability gate.

A full pipeline migration would require the pipeline to gain hooks for session
persistence, audit emission, and buffered-stream mode — a large surface change
that is out of scope for v1 and is deferred to v2 (see "Non-goals"). The
tractable v1 is a **behavior-preserving partial migration**: ai-chat adopts the
four shared primitives (unified error sender, shared rate limiter, shared model
resolution, SDK retry + circuit breaker) while keeping its session / audit /
buffered-stream / multimodal specifics in place.

## What Changes

### 1. Convergence boundary (normative — implemented)

The convergence boundary defines which parts of ai-chat moved to shared modules
vs. which stay session-specific:

- **Moved to shared modules (implemented):**
  - Error sending → unified `sendRouteError` with a new `"ai-chat"` format
    builder (`error-senders.ts:362`) that preserves the existing
    `{ error: { code, message, retryable, requestId, retryCount, errorClass } }`
    body (and the 429 `retryAfterSeconds` field) the web frontend expects.
  - Rate limiting → shared `createIpRateLimiter` (`ai-chat.ts:841`), keyed on
    `x-user-id`, with bounded eviction; `userRateWindows` and `enforceRateLimit`
    are retired.
  - Model resolution → ai-chat's `resolveModel` delegates the neutral lookup
    (active-model filtering, name→model matching) to the shared
    `model-resolution.ts` primitives (`filterActiveModels`,
    `findConfiguredModel`); the session-precedence wrapper stays in ai-chat.
  - Retry + breaker → `callChatCompletionsWithRetry` retired; replaced by
    `performUpstreamCall` (`ai-chat.ts:603`) threading a surface-owned
    `AI_CHAT_MAX_RETRIES` (= 2) per-call through `PerRequestOptions.maxRetries`
    (NOT `ctx.config.maxRetries`) and relying on the SDK retry + the circuit
    breaker already wired inside `ChatCompletionsClient`.
- **Stays session-specific (in scope to keep, v1):** session persistence, audit
  events, buffered SSE drain + re-emit, multimodal attachment handling, the
  session-precedence ordering inside `resolveModel`, the `AiChatRouteError`
  class (re-homed to `src/errors.ts:91` as the typed thrown error the format
  builder maps), the `parseUpstreamError` mapping (`ai-chat.ts:262`),
  `isTransientUpstreamStatus` (`ai-chat.ts:249`) and `classifyNetworkFailure`
  (`ai-chat.ts:302`) retained as classification helpers consumed by
  `parseUpstreamError` and `performUpstreamCall`.
- **Deferred to v2 (non-goals):** pipeline hooks for session persistence, audit
  emission, and buffered-stream mode that would let ai-chat run *through*
  `request-pipeline.ts`.

### 2. Unified error sender adoption (implemented)

An `"ai-chat"` format was added to `src/routes/error-senders.ts`
(`ErrorFormat` union at `error-senders.ts:28`; `formatAiChatError` builder at
`error-senders.ts:362`). ai-chat's private `sendRouteError` was replaced by a
call to the unified `sendRouteError(reply, error, log, "ai-chat", requestId)`.
The `"ai-chat"` format builder maps the `AiChatRouteError` fields (`code`,
`message`, `retryable`, `retryCount`, `errorClass`) into the existing
`{ error: { ... } }` envelope. `AiChatRouteError` was re-homed to
`src/errors.ts:91` as a `GatewayError` subclass for hierarchy consistency and to
break the import cycle. Classification is performed by a dedicated
`instanceof AiChatRouteError` branch in `classifyError`
(`error-senders.ts:155`, before the `RouteError` branch at `error-senders.ts:172`)
— the branch is what recognizes the error, NOT the re-parenting alone. The 429
rate-limit response is routed through the unified sender by throwing an
`AiChatRouteError(429, "RATE_LIMITED", ..., { retryAfterSeconds })` carrying the
`retryAfterSeconds` field; the builder includes `retryAfterSeconds` ONLY when
present (non-429 bodies stay byte-identical, no extra key). No change to the
body shape the web frontend consumes.

### 3. Shared rate limiter adoption (implemented)

`userRateWindows` + `enforceRateLimit` were replaced with a
`createIpRateLimiter({ windowMs: 60_000, maxRequests: 30, maxEntries:
config.rateLimitMapMaxEntries })` instance (`ai-chat.ts:841`) scoped to the
ai-chat route plugin, keyed on the extracted `x-user-id` (the session identity,
NOT the gateway token — ai-chat's auth model is per-user, distinct from the
gateway per-token limiter, and the two stay separate per the
`gateway-auth-hardening` spec). The limiter uses the shared bounded-eviction
`maxEntries` so ai-chat's previously-unbounded Map gains the same memory bound.
The 30 RPM window (`RATE_LIMIT_MAX_REQUESTS`) and 60s window
(`RATE_LIMIT_WINDOW_MS`) are preserved; the 429 response body and
`retryAfterSeconds` semantics are unchanged. The limiter is called at
`ai-chat.ts:913` via `rateLimiter.check(userId, nowMillis())`.

### 4. Retry retirement (implemented — behavior-preserving)

`callChatCompletionsWithRetry` was retired and replaced by
`performUpstreamCall` (`ai-chat.ts:603`), which calls
`client.createCompletion` / `createCompletionStream` directly with a
surface-owned `PerRequestOptions.maxRetries: AI_CHAT_MAX_RETRIES` (= 2, the
renamed `MAX_TRANSIENT_RETRIES`; NOT `ctx.config.maxRetries`). The circuit
breaker (already inside the client) is the primary short-circuit boundary.
The hand-rolled retry loop's transient classification is replaced by the SDK's
transient classification (429/5xx/connection errors).

**Implementation note:** `isTransientUpstreamStatus` (`ai-chat.ts:249`) and
`classifyNetworkFailure` (`ai-chat.ts:302`) are **retained** (not retired as
originally planned). They are consumed by `parseUpstreamError`
(`ai-chat.ts:262,265`) for the status→code/message mapping and by
`performUpstreamCall` (`ai-chat.ts:699,702,724`) for `retryCount` derivation
and connection-failure classification. Retiring them would require duplicating
their logic inline — they serve as the single source of truth for the
status→code→`retryable` mapping consumed by both the `"ai-chat"` format builder
and the `retryCount` observation wrapper.

The `retryCount` / `errorClass` telemetry in audit events is preserved by the
`try/catch` inside `performUpstreamCall` (`ai-chat.ts:674-730`) that counts
attempts: `retryCount = AI_CHAT_MAX_RETRIES` on terminal transient failure (3
attempts), `retryCount = 0` on non-retried failure (4xx-other-than-429, 504
timeout pass-through, circuit-open). The observable retry budget (3 attempts
today: 1 + `AI_CHAT_MAX_RETRIES`) is preserved by threading the surface-owned
budget per-call; the gateway `max_retries` default (0) is deliberately NOT used
(it would regress to 1 attempt and break the `toHaveBeenCalledTimes(3)` /
`retryCount: 2` acceptance gate) — see design.md Decision 4 for the
load-bearing reconciliation.

### 5. Model resolution delegation (implemented)

ai-chat's `resolveModel` (`ai-chat.ts:408`) keeps its session-precedence wrapper
(existing session model vs. client model vs. default vs. first-active) but
delegates the neutral pieces — `filterActiveModels` (`ai-chat.ts:420`,
already shared) and `findConfiguredModel` (`ai-chat.ts:441`, replacing the
former inline `activeModels.find(...)` closure) — to
`src/routes/model-resolution.ts`. The `findRoutable` closure
(`ai-chat.ts:437-446`) wraps the shared lookup with an active-set gate
(rejecting a matched-but-inactive model as unroutable → 400). The wrapper
continues to throw `AiChatRouteError` (503 on no configured model, 400 on an
unroutable requested model) via the `errorFactory` pattern already used by
`ensureModelRuntimeReady` (`ai-chat.ts:822-829`).

### 6. Pipeline-hook needs (non-goals, deferred to v2)

The session persistence, audit emission, and buffered-stream re-emission are
called out as **explicit non-goals** for this change. They stay in ai-chat. A v2
change may propose pipeline hooks (e.g. a `beforeUpstream` / `afterUpstream`
hook pair, or a buffered-stream mode flag on the pipeline) to let ai-chat run
through `request-pipeline.ts`; this change does not design those hooks, only
notes the seam where they would attach.

## Capabilities

### Modified Capabilities

- `web-ai-chat-production` — modifies the rate-limiting-and-bounded-retry
  requirement to reference the shared bounded limiter and the SDK retry +
  circuit breaker (retiring the hand-rolled loop), and modifies the
  error-response requirement to reference the unified `"ai-chat"` format builder
  while preserving the existing body shape. Adds an explicit requirement that
  ai-chat reuses shared model-resolution primitives.
- `upstream-resilience` — modifies the retry requirement to state that the web
  ai-chat path SHALL apply `max_retries` per-call (parity with the direct-model
  path) and SHALL rely on the SDK retry + circuit breaker rather than a
  hand-rolled loop; the existing ai-chat timeout pass-through scenario is
  preserved.
- `gateway-auth-hardening` — adds a clarifying requirement that the ai-chat
  per-user limiter SHALL use the shared `createIpRateLimiter` primitive with
  bounded eviction (the gateway limiter stays per-token; the two remain
  independent but share the same bounded-limiter implementation).

### New Capabilities

None. The convergence refines existing capabilities whose intent already aligns
(error handling, resilience, rate limiting, model resolution). A new
`ai-chat-pipeline-convergence` capability would fragment the ai-chat contract
across two specs; the convergence belongs in `web-ai-chat-production` alongside
the existing session/retry/error requirements.

## Impact

- **Code:**
  - `src/routes/error-senders.ts` — `"ai-chat"` added to `ErrorFormat`
    (`error-senders.ts:28`); `formatAiChatError` builder at
    `error-senders.ts:362`; `classifyError` gained a dedicated
    `instanceof AiChatRouteError` branch at `error-senders.ts:155` (before
    `RouteError` at `error-senders.ts:172`) — the branch is what recognizes the
    error (NOT the re-parenting alone).
  - `src/routes/ai-chat.ts` — retired `sendRouteError`, `enforceRateLimit`,
    `userRateWindows`, `callChatCompletionsWithRetry`; adopted the shared
    limiter (`ai-chat.ts:841`), the unified sender, and a surface-owned
    per-call `maxRetries: AI_CHAT_MAX_RETRIES` (`ai-chat.ts:654`); `resolveModel`
    delegates to shared primitives; **KEPT** `parseUpstreamError`
    (`ai-chat.ts:262`), `isTransientUpstreamStatus` (`ai-chat.ts:249`), and
    `classifyNetworkFailure` (`ai-chat.ts:302`) as classification helpers
    consumed by `parseUpstreamError` and `performUpstreamCall`.
  - `src/errors.ts` — `AiChatRouteError` re-homed here (`errors.ts:91`) as a
    `GatewayError` subclass (breaks the import cycle; for hierarchy
    consistency), with a `retryAfterSeconds?` field (`errors.ts:95`).
  - No change to `src/routes/request-pipeline.ts` (the inference surfaces already
    use the pipeline; this change does NOT touch `responses.ts`).
- **APIs:** No change to any request/response shape on `/api/ai-chat/*`. The
  error body, the 429 rate-limit body (including `retryAfterSeconds`), the SSE
  event sequence, and the success bodies are all preserved verbatim — the
  acceptance gate is that `ai-chat-routes.test.ts`, `ai-chat-lifecycle.test.ts`,
  and `web-ai-chat-*.test.ts` pass unchanged. No test-config `maxRetries`
  reconciliation is required (the surface-owned `AI_CHAT_MAX_RETRIES = 2` is
  threaded per-call, so `baseConfig().maxRetries = 0` is untouched).
- **Dependencies:** none added.
- **Config:** no new config keys. ai-chat threads the existing
  `config.rateLimitMapMaxEntries`, `config.circuitBreakerFailureThreshold`,
  `config.circuitBreakerCooldownMs` (consumed by the client constructor at
  `ai-chat.ts:869-870`) into the shared limiter and the client; the per-call
  retry budget is the surface-owned `AI_CHAT_MAX_RETRIES` (NOT
  `ctx.config.maxRetries`). The `RATE_LIMIT_MAX_REQUESTS` (30) and
  `RATE_LIMIT_WINDOW_MS` (60s) constants are preserved.
- **Tests:** existing ai-chat tests are the acceptance gate. The retry-count
  tests (`fetchMock` called 3×, `retryCount: 2`) drive the reconciliation
  decision in design.md Decision 4 — the observable retry budget is preserved.
  New unit tests (`ai-chat-error-format.test.ts`, `ai-chat-rate-limit.test.ts`)
  assert the shared-limiter eviction applies to the ai-chat `x-user-id` key and
  that the `"ai-chat"` format builder produces the exact legacy body.
- **Non-goals:** full pipeline adoption (session/audit/buffered-stream hooks);
  unifying the ai-chat per-user limiter with the gateway per-token limiter;
  changing the ai-chat error body shape; touching `responses.ts` or the three
  inference-surface handlers; per-direct-model retry override on the ai-chat
  path (the gateway `max_retries` default applies); circuit-breaker state
  persistence.
