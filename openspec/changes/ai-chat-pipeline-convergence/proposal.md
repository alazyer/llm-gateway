# Proposal — ai-chat-pipeline-convergence

## Why

`src/routes/ai-chat.ts` (1,830 lines) is the request handler for the web AI chat
API (`/api/ai-chat/*`). It is a **parallel** request pipeline: it does not import
`src/routes/request-pipeline.ts`, `src/routes/error-senders.ts`, or
`src/rate-limit.ts`, and it carries its own parallel ecosystem for four concerns
that the three inference surfaces (`/v1/responses`, `/v1/chat/completions`,
`/v1/messages`) already share through unified modules. Every pipeline fix — a new
error category, a capability gate, a resilience knob — must be manually
replicated in ai-chat, and the divergence has already produced latent gaps (see
"Current divergence" below). This is the single largest maintainability debt in
the codebase and the #1 improvement of [COM-546](mention://issue/01a06e9e-8e94-7a37-8517-902414f13ae2).

### Current divergence

1. **Error class + sender.** ai-chat defines `AiChatRouteError`
   (`ai-chat.ts:155`) and its own `sendRouteError` (`ai-chat.ts:844`), separate
   from the unified `RouteError` / `GatewayError` (`src/errors.ts`) and the
   single `sendRouteError(reply, error, log, format, requestId)` in
   `src/routes/error-senders.ts` that classifies once and delegates to a
   `"gateway" | "anthropic" | "openai"` format builder. ai-chat's sender emits a
   bespoke `{ error: { code, message, retryable, requestId, retryCount, errorClass } }`
   body shape that the web frontend depends on, so it cannot be swapped
   wholesale for an existing format builder — it needs a dedicated `"ai-chat"`
   format (or an adapter) that preserves that exact body.

2. **Retry.** ai-chat carries a hand-rolled retry loop
   `callChatCompletionsWithRetry` (`ai-chat.ts:621`, ~140 lines,
   `MAX_TRANSIENT_RETRIES = 2`) with its own transient classification
   (`isTransientUpstreamStatus`, `classifyNetworkFailure`,
   `parseUpstreamError`). Its `ChatCompletionsClient` is constructed with
   `maxRetries: 0` (`ai-chat.ts:883`), so only the hand-rolled loop retries;
   the SDK's built-in transient retry + exponential backoff is disabled, and
   the per-model circuit breaker (already wired inside
   `ChatCompletionsClient.createCompletion` / `createCompletionStream` via
   `withCircuitBreaker`) is buried inside the loop's `catch` rather than
   consulted as the primary resilience boundary. The three inference surfaces,
   by contrast, thread `ctx.config.maxRetries` per-call (`request-pipeline.ts:754,820`)
   and rely on the SDK retry + breaker, with no hand-rolled loop.

3. **Model resolution.** ai-chat defines its own `resolveModel`
   (`ai-chat.ts:460`) with session-aware precedence (existing session's stored
   model vs. client model vs. `config.defaultModel`), returning
   `{ model, stampedModel }` and throwing `AiChatRouteError` (503/400). It
   already reuses the shared primitives `filterActiveModels` and
   `ensureModelRuntimeReady` from `src/routes/model-resolution.ts` (the thin
   wrappers that throw surface-specific errors), but the session-precedence
   **ordering** itself is duplicated logic, and `request-pipeline.ts`'s
   `resolveModel` (`request-pipeline.ts:316`) solves a different problem
   (chain vs. direct model, throws `RouteError` 404). The shared
   `model-resolution.ts` deliberately returns neutral lookups (no throw) so each
   surface keeps a thin wrapper; ai-chat's wrapper is the duplication that
   should delegate.

4. **Rate limiter.** ai-chat defines an unbounded in-memory limiter
   `userRateWindows` (`ai-chat.ts:84`, `Map<string, number[]>`, 30 RPM) keyed on
   `x-user-id`, with no eviction. The shared `createIpRateLimiter`
   (`src/rate-limit.ts`) already implements the same sliding-window algorithm
   **plus** a bounded-eviction `maxEntries` guard and an exposed `windows` Map
   for test assertions. ai-chat's `enforceRateLimit` (`ai-chat.ts:280`) is a
   literal copy of the pre-extraction algorithm, minus the eviction.

### Why a partial migration now (v1), not a full pipeline adoption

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

### 1. Convergence boundary (normative)

Define exactly which parts of ai-chat move to shared modules / pipeline hooks vs.
which stay session-specific:

- **Moves to shared modules (in scope, v1):**
  - Error sending → unified `sendRouteError` with a new `"ai-chat"` format
    builder that preserves the existing `{ error: { code, message, retryable,
    requestId, retryCount, errorClass } }` body (and the 429 `retryAfterSeconds`
    field) the web frontend expects.
  - Rate limiting → shared `createIpRateLimiter`, keyed on `x-user-id`, with
    bounded eviction; `userRateWindows` and `enforceRateLimit` are retired.
  - Model resolution → ai-chat's `resolveModel` delegates the neutral lookup
    (active-model filtering, default/first-active fallback) to the shared
    `model-resolution.ts` primitives; the session-precedence wrapper stays in
    ai-chat but calls the primitives.
  - Retry + breaker → retire `callChatCompletionsWithRetry`; thread a
    surface-owned `AI_CHAT_MAX_RETRIES` (= 2) per-call through
    `PerRequestOptions.maxRetries` (NOT `ctx.config.maxRetries`) and rely on
    the SDK retry + the circuit breaker already wired inside
    `ChatCompletionsClient`.
- **Stays session-specific (in scope to keep, v1):** session persistence, audit
  events, buffered SSE drain + re-emit, multimodal attachment handling, the
  session-precedence ordering inside `resolveModel`, the `AiChatRouteError`
  class (retained as the typed thrown error the format builder maps).
- **Deferred to v2 (non-goals):** pipeline hooks for session persistence, audit
  emission, and buffered-stream mode that would let ai-chat run *through*
  `request-pipeline.ts`.

### 2. Unified error sender adoption

Add an `"ai-chat"` format to `src/routes/error-senders.ts` (alongside
`"gateway" | "anthropic" | "openai"`). ai-chat's `sendRouteError` is replaced by
a call to the unified `sendRouteError(reply, error, log, "ai-chat", requestId)`.
To preserve the existing body, the `"ai-chat"` format builder maps the
`AiChatRouteError` fields (`code`, `message`, `retryable`, `retryCount`,
`errorClass`) into the existing `{ error: { ... } }` envelope. `AiChatRouteError`
is re-homed to `src/errors.ts` as a `GatewayError` subclass for hierarchy
consistency / to break the import cycle — but classification is performed by a
**dedicated `instanceof AiChatRouteError` branch in `classifyError`** (before
the `RouteError` branch), because `classifyError` never matches `GatewayError`
directly; re-parenting alone would NOT cause recognition (it would fall through
to unknown-500). The 429 rate-limit response is routed through the unified sender
by throwing an `AiChatRouteError(429, "RATE_LIMITED", ..., { retryAfterSeconds })`
carrying a new `retryAfterSeconds` field; the builder includes `retryAfterSeconds`
ONLY when present (non-429 bodies stay byte-identical, no extra key). No change
to the body shape the web frontend consumes.

### 3. Shared rate limiter adoption

Replace `userRateWindows` + `enforceRateLimit` with a `createIpRateLimiter`
instance scoped to the ai-chat route plugin, keyed on the extracted `x-user-id`
(the session identity, NOT the gateway token — ai-chat's auth model is per-user,
distinct from the gateway per-token limiter, and the two stay separate per the
`gateway-auth-hardening` spec). The limiter uses the shared bounded-eviction
`maxEntries` (threaded from `config.rateLimitMapMaxEntries`) so ai-chat's
previously-unbounded Map gains the same memory bound the gateway limiter has.
The 30 RPM window (`RATE_LIMIT_MAX_REQUESTS`) and 60s window
(`RATE_LIMIT_WINDOW_MS`) are preserved; the 429 response body and
`retryAfterSeconds` semantics are unchanged.

### 4. Retry retirement (behavior-preserving)

Retire `callChatCompletionsWithRetry` and have ai-chat call
`client.createCompletion` / `createCompletionStream` directly with a
surface-owned `PerRequestOptions.maxRetries: AI_CHAT_MAX_RETRIES` (= 2, the
renamed `MAX_TRANSIENT_RETRIES`; NOT `ctx.config.maxRetries`). The circuit
breaker (already inside the client) becomes the primary short-circuit boundary.
The hand-rolled transient classification (`isTransientUpstreamStatus`,
`classifyNetworkFailure`) is retired in favor of the SDK's transient
classification (429/5xx/connection errors) — the same classification the
inference surfaces rely on (parity is "SDK retry + circuit breaker, no
hand-rolled loop", not "shares the `ctx.config.maxRetries` knob"). The existing
`retryCount` / `errorClass` telemetry in audit events is preserved by a
**surface-owned observation wrapper** that counts attempts in the `try/catch`
around the direct call — `retryCount` is NOT observable on the thrown error
anywhere, so this wrapper is the SOLE mechanism (not a fallback). The observable
retry budget (3 attempts today: 1 + `AI_CHAT_MAX_RETRIES`) is preserved by
threading the surface-owned budget per-call; the gateway `max_retries` default
(0) is deliberately NOT used (it would regress to 1 attempt and break the
`toHaveBeenCalledTimes(3)` / `retryCount: 2` acceptance gate) — see design.md
Decision 4 for the load-bearing reconciliation.

### 5. Model resolution delegation

ai-chat's `resolveModel` keeps its session-precedence wrapper (existing session
model vs. client model vs. default vs. first-active) but delegates the neutral
pieces — `filterActiveModels` (already used), `findConfiguredModel` lookup, and
the default→first-active fallback — to `src/routes/model-resolution.ts`. The
wrapper continues to throw `AiChatRouteError` (503 on no configured model, 400
on an unroutable requested model) via the `errorFactory` pattern already used by
`ensureModelRuntimeReady`. This removes the duplicated lookup/fallback logic
without changing ai-chat's resolution semantics or error status codes.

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
  - `src/routes/error-senders.ts` — add `"ai-chat"` to `ErrorFormat` and a
    `formatAiChatError` builder; `classifyError` gains a dedicated
    `instanceof AiChatRouteError` branch (before `RouteError`) — the branch is
    what recognizes the error (NOT the re-parenting alone).
  - `src/routes/ai-chat.ts` — retire `sendRouteError`, `enforceRateLimit`,
    `userRateWindows`, `callChatCompletionsWithRetry`, `isTransientUpstreamStatus`,
    `classifyNetworkFailure`; adopt the shared limiter, the unified sender, and a
    surface-owned per-call `maxRetries: AI_CHAT_MAX_RETRIES`; `resolveModel`
    delegates to shared primitives; KEEP `parseUpstreamError` as the mapping
    source.
  - `src/errors.ts` — re-home `AiChatRouteError` here as a `GatewayError`
    subclass (breaks the import cycle; for hierarchy consistency), adding a
    `retryAfterSeconds?` field.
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
  `config.circuitBreakerCooldownMs` (already consumed by the client constructor
  at `ai-chat.ts:884-885`) into the shared limiter and the client; the per-call
  retry budget is the surface-owned `AI_CHAT_MAX_RETRIES` (NOT
  `ctx.config.maxRetries`). The `RATE_LIMIT_MAX_REQUESTS` (30) and
  `RATE_LIMIT_WINDOW_MS` (60s) constants are preserved.
- **Tests:** existing ai-chat tests are the acceptance gate. The retry-count
  tests (`fetchMock` called 3×, `retryCount: 2`) drive the reconciliation
  decision in design.md Decision 4 — the observable retry budget must be
  preserved. New unit tests assert the shared-limiter eviction applies to the
  ai-chat `x-user-id` key and that the `"ai-chat"` format builder produces the
  exact legacy body.
- **Non-goals:** full pipeline adoption (session/audit/buffered-stream hooks);
  unifying the ai-chat per-user limiter with the gateway per-token limiter;
  changing the ai-chat error body shape; touching `responses.ts` or the three
  inference-surface handlers; per-direct-model retry override on the ai-chat
  path (the gateway `max_retries` default applies); circuit-breaker state
  persistence.
