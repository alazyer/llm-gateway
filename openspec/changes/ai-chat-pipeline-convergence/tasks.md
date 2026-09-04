# Tasks — ai-chat-pipeline-convergence

Ordered implementation work. Each task cites the requirement it satisfies and
the target file(s). Implementation is Stage 2/3 — this list is the Architect's
requirement-aligned handoff to the Planner. The acceptance gate is that
`tests/ai-chat-routes.test.ts`, `tests/ai-chat-lifecycle.test.ts`, and
`tests/web-ai-chat-*.test.ts` pass **unchanged** (modulo the
`retryCount`-derivation verification noted in D1).

## Stage A — Unified error sender adoption (web-ai-chat-production: MODIFIED)

- [ ] **A1.** Re-home `AiChatRouteError` from `src/routes/ai-chat.ts` to
  `src/errors.ts` as a `GatewayError` subclass, preserving its
  `(statusCode, code, message, options?)` constructor and its fields
  (`statusCode`, `code`, `retryable`, `retryCount`, `errorClass`), AND **add a
  `retryAfterSeconds?: number` field** (Q3) so the 429 rate-limit response can
  carry it through the unified sender. Update the import in `ai-chat.ts`.
  Re-parenting to `GatewayError` is for hierarchy/place-in-tree consistency
  only (so future `instanceof GatewayError` checks don't miss it, and to break
  the `error-senders.ts → ai-chat.ts` import cycle) — it does NOT, by itself,
  cause `classifyError` to recognize the error (Q2: `classifyError` never
  matches `GatewayError` directly); recognition is done by the dedicated
  `instanceof AiChatRouteError` branch in A2. `instanceof GatewayError` does NOT
  match `UpstreamHttpError`/`UpstreamTimeoutError` (intentional), so upstream
  errors thrown by the client are still classified as `upstream`.
  - *Files:* `src/errors.ts`, `src/routes/ai-chat.ts`
  - *Requirement:* "Unified error sender preserves the ai-chat body shape"
  - *Risk note:* behavior-preserving — `AiChatRouteError` keeps the same
    constructor signature so every `new AiChatRouteError(...)` call site
    compiles unchanged (the new `retryAfterSeconds` is an optional field).

- [ ] **A2.** Add `"ai-chat"` to the `ErrorFormat` union and add a
  `formatAiChatError(info: ErrorCategory)` builder in
  `src/routes/error-senders.ts` that emits the exact legacy body
  `{ error: { code, message, retryable, requestId, retryCount, errorClass } }`
  and includes `retryAfterSeconds` ONLY when the error carries it (the 429
  case) — so non-429 bodies stay byte-identical with no extra key (Q3). Extend
  `classifyError` with a dedicated `instanceof AiChatRouteError` branch (BEFORE
  the `RouteError` branch — Q2; without it the error falls through to
  unknown-500) producing an `ai-chat-route` category that carries the error's
  `code`/`message`/`retryable`/`retryCount`/`errorClass` (and `retryAfterSeconds`
  when present). Extend `ErrorCategory` with the ai-chat-specific fields. Wire
  `"ai-chat"` into the `builder` selection in `sendRouteError`.
  - *Files:* `src/routes/error-senders.ts`
  - *Requirement:* "Unified error sender preserves the ai-chat body shape";
    "Circuit-open surfaces as the ai-chat error envelope"
  - *Risk note:* additive — no existing format builder changes. The
    `circuit-open` category already carries `retryAfter` (header); the
    `"ai-chat"` builder maps it into the legacy envelope as upstream-unavailable
    503 (preserving the frontend's existing upstream-unavailable handling).

- [ ] **A3.** Replace ai-chat's private `sendRouteError` (`ai-chat.ts:844`) with
  calls to the unified `sendRouteError(reply, error, request.log, "ai-chat", requestId)`
  at every existing `sendRouteError` call site in `ai-chat.ts`. The 429
  rate-limit branch (`ai-chat.ts:939-949`) SHALL throw an
  `AiChatRouteError(429, "RATE_LIMITED", ..., { retryable: true, retryCount: 0,
  errorClass: "RATE_LIMITED", retryAfterSeconds })` and route it through the
  unified sender (Q3 — NO divergent inline 429 send; the `"ai-chat"` builder
  includes `retryAfterSeconds` only when present, so the body is byte-identical).
  Delete the private `sendRouteError` and `toErrorPayload` (fold
  `toErrorPayload`'s field mapping into the `formatAiChatError` builder).
  - *Files:* `src/routes/ai-chat.ts`
  - *Requirement:* "Unified error sender preserves the ai-chat body shape"
  - *Risk note:* the unified sender resets `content-type` to
    `application/json` before sending — strictly safer than the private sender;
    the stream-error path (`ai-chat.ts:1333`) emits an SSE `error` event
    (not a JSON body), so `toErrorPayload`'s shape is preserved there as the
    SSE `error` event payload. The SSE `error` event MUST remain
    byte-identical (it is consumed by the frontend's stream parser).

## Stage B — Shared rate limiter adoption (gateway-auth-hardening: ADDED)

- [ ] **B1.** Replace `userRateWindows` + `enforceRateLimit` (`ai-chat.ts:84,280`)
  with an `createIpRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, maxRequests:
  RATE_LIMIT_MAX_REQUESTS, maxEntries: options.config.rateLimitMapMaxEntries })`
  instance scoped to the `aiChatRoutes` plugin closure. Call `limiter.check(userId,
  nowMillis())` at the site of the current `enforceRateLimit(userId)` call
  (`ai-chat.ts:928`). Delete `userRateWindows`, `enforceRateLimit`.
  - *Files:* `src/routes/ai-chat.ts`
  - *Requirement:* "ai-chat limiter uses the shared primitive with bounded
    eviction"; "ai-chat limiter budget and window are preserved"
  - *Risk note:* the `check()` semantics match `enforceRateLimit` exactly (same
    window filter, same `Retry-After` derivation). The `RATE_LIMIT_MAX_REQUESTS`
    (30) and `RATE_LIMIT_WINDOW_MS` (60s) constants are preserved. The
    `maxEntries` eviction is additive (only triggers on overflow).

- [ ] **B2.** Add a test asserting that the ai-chat limiter evicts under
  `x-user-id` churn (drive > `maxEntries` distinct users and assert the
  `windows` Map size does not exceed `maxEntries`). Reuse the shared limiter's
  exposed `windows` Map for the assertion. Verify the 429 body
  (`RATE_LIMITED` + `retryAfterSeconds`) and the `rate_limited` audit event are
  unchanged.
  - *Files:* `tests/ai-chat-routes.test.ts` (or a new `tests/ai-chat-rate-limit.test.ts`)
  - *Requirement:* "ai-chat limiter uses the shared primitive with bounded
    eviction"; "ai-chat limiter stays independent of the gateway per-token limiter"

## Stage C — Retry retirement (upstream-resilience: MODIFIED)

- [ ] **C1.** Rename `MAX_TRANSIENT_RETRIES` to `AI_CHAT_MAX_RETRIES` (value
  unchanged: 2). Thread it as `PerRequestOptions.maxRetries: AI_CHAT_MAX_RETRIES`
  on the direct `client.createCompletion` / `createCompletionStream` calls that
  replace `callChatCompletionsWithRetry` (see C2). This is the ai-chat
  surface's owned retry budget, independent of `ctx.config.maxRetries`
  (preserving today's behavior where the hand-rolled loop ignored the gateway
  `max_retries` knob).
  - *Files:* `src/routes/ai-chat.ts`
  - *Requirement:* "Web ai-chat path applies max_retries per-call (parity)";
    "Web ai-chat observable retry budget is preserved"
  - *Risk note:* Decision 4 (a) — the minimal-diff, behavior-preserving choice.
    `baseConfig()` in the tests sets `maxRetries: 0`; threading
    `AI_CHAT_MAX_RETRIES = 2` per-call (not `ctx.config.maxRetries`) preserves
    the 3-attempt observable budget without touching the test config.

- [ ] **C2.** Delete `callChatCompletionsWithRetry` (`ai-chat.ts:621-760`) and
  its private classifiers `isTransientUpstreamStatus` (`ai-chat.ts:301`),
  `classifyNetworkFailure` (`ai-chat.ts:354`). Replace the two call sites
  (`ai-chat.ts:1065` non-stream, `ai-chat.ts:1218` stream) with direct
  `client.createCompletion(upstreamRequest, undefined, { timeoutMs,
  maxRetries: AI_CHAT_MAX_RETRIES })` / `client.createCompletionStream(
  upstreamRequest, undefined, { timeoutMs, maxRetries: AI_CHAT_MAX_RETRIES,
  signal })` calls, wrapped in a `try/catch` that derives `retryCount` (C3)
  for audit telemetry and maps the thrown `UpstreamHttpError` /
  `UpstreamCircuitOpenError` into the legacy ai-chat error envelope via the
  unified sender. The `disconnectController.signal` is forwarded on the
  buffered non-stream + stream paths (unchanged).
  - *Files:* `src/routes/ai-chat.ts`
  - *Requirement:* "Web ai-chat path applies max_retries per-call (parity)";
    "Web ai-chat timeout pass-through is preserved without a hand-rolled loop"
  - *Risk note:* the circuit breaker (already in the client) becomes the
    primary short-circuit. The 406 streaming-fallback branch does not apply to
    ai-chat (ai-chat always uses `chat-completions` natively and does not send
    the Anthropic streaming `Accept` header) — confirmed: ai-chat builds a
    plain `ChatCompletionRequest` with no surface pivot.

- [ ] **C3.** Implement `retryCount` derivation for audit telemetry so the
  terminal `retryCount: 2` observable contract is preserved. **`retryCount` is
  NOT observable on the thrown error anywhere** (Q5: the SDK's `APIError` has no
  retry-count field; `createUpstreamErrorMapper` drops it; `UpstreamHttpError`
  carries only `statusCode`/`statusText`/`body`; `withCircuitBreaker` does not
  annotate it) — so a **surface-owned observation wrapper is the SOLE
  mechanism**, not a fallback. Count attempts in the `try/catch` around the
  direct `createCompletion` / `createCompletionStream` call (one increment per
  caught-and-rethrown transient, capping at `AI_CHAT_MAX_RETRIES`). Drop the
  "derive from `UpstreamHttpError`'s retry info" framing — that info is never
  available (a dead branch). The deterministic contract: `retryCount =
  AI_CHAT_MAX_RETRIES` (= 2) on terminal transient failure (3 attempts),
  `retryCount = 0` on non-retried failures (4xx-other-than-429, 504 timeout
  pass-through, circuit-open).
  - *Files:* `src/routes/ai-chat.ts`
  - *Requirement:* "Web ai-chat observable retry budget is preserved";
    "Retry budget is preserved on terminal transient failure"
  - *Risk note:* the existing tests assert `retryCount: 2` and
    `fetchMock` called 3× for repeated 503 / network failure / timeout — these
    are the acceptance gate. If the SDK's backoff+jitter changes the attempt
    timing (not the count), the tests still pass (they assert count, not
    timing).

- [ ] **C4.** **KEEP `parseUpstreamError`** (`ai-chat.ts:314`) as the
  source-of-truth status→code mapping consumed by the `"ai-chat"` format
  builder / the `classifyError` ai-chat branch (do NOT delete it; do NOT fold
  an ad-hoc mapping into the builder). The mapping, the early-returns, and the
  message-extraction eligibility are all load-bearing and MUST be reproduced
  verbatim — see the `parseUpstreamError` mapping table in `design.md`
  (Decision 4). The exact table:
  401→`UNAUTHORIZED`/`retryable:false`/localized-message (early-return, NO
  payload extraction); 403→`FORBIDDEN`/`false`/localized (early-return);
  429→`RATE_LIMITED`/`true`/localized (early-return);
  400|422→`VALIDATION_ERROR`/`false`/upstream-`body.error.message`-or-localized;
  408→`UPSTREAM_TIMEOUT`/`true`/upstream-or-localized;
  500/502/503/504/other-transient→`UPSTREAM_UNAVAILABLE`/`true`/upstream-or-localized;
  other→`UPSTREAM_UNAVAILABLE`/`false`/upstream-or-localized. The 401/403/429
  early-returns MUST NOT honor the upstream `body.error.message`; the
  400/422/408/default paths MUST honor it (`body.error.message` string, or
  `body.error` string, else localized; non-JSON payload → localized). The
  `errorClass === code` invariant holds for all paths.
  - *Files:* `src/routes/ai-chat.ts`, `src/routes/error-senders.ts`
  - *Requirement:* "Unified error sender preserves the ai-chat body shape"
  - *Risk note:* this is the one place a behavior-preserving migration silently
    regresses if the builder "rationalizes" the mapping — pin the table and
    reproduce it from `parseUpstreamError` as the single source of truth.

## Stage D — Model resolution delegation (web-ai-chat-production: ADDED)

- [ ] **D1.** Replace the inline `findActive` closure (`ai-chat.ts:484-485`)
  with `findConfiguredModel(config, name)` from `src/routes/model-resolution.ts`.
  Keep the session-precedence wrapper (`sessionModel ?? clientModel ??
  config.defaultModel`), the `{ model, stampedModel }` return shape, the
  `AiChatRouteError` throws (503 on no configured/active model, 400 on an
  unroutable requested model), the default→first-active fallback
  (`ai-chat.ts:500-503`), and the mid-session model-switch logic unchanged.
  - *Files:* `src/routes/ai-chat.ts`
  - *Requirement:* "Model resolution delegates lookup to the shared primitive";
    "Unroutable model still surfaces as ai-chat VALIDATION_ERROR"
  - *Risk note:* `filterActiveModels` (`ai-chat.ts:472`) is already shared —
    unchanged. `findConfiguredModel` does `config.models.find(m => m.name === name)`,
    identical to the inline `activeModels.find(...)`. Note: the inline closure
    searches `activeModels` (the filtered set), while `findConfiguredModel`
    searches `config.models` (unfiltered) — the wrapper MUST filter to active
    AFTER the lookup (reject an inactive matched model as unroutable), or keep
    the lookup on `activeModels`. The Planner MUST preserve the "a matched but
    inactive model is unroutable → 400" semantics — verify with the existing
    `web-ai-chat-model-resolution.test.ts`.

## Stage E — Verification (acceptance gate)

- [ ] **E1.** Run the full ai-chat test suite:
  `pnpm test -- ai-chat-routes ai-chat-lifecycle web-ai-chat-stream
  web-ai-chat-model-resolution web-ai-chat-multimodal web-ai-chat-history
  web-ai-chat-multimodal-composer`. All MUST pass unchanged. The retry-count
  tests (`fetchMock` 3×, `retryCount: 2`) and the rate-limit test
  (`retryAfterSeconds`, `RATE_LIMITED` body) are the load-bearing assertions.
  - *Requirement:* all modified/added scenarios — the test suite IS the
    acceptance gate.

- [ ] **E2.** Add a focused test for the `"ai-chat"` format builder
  (`tests/error-senders.test.ts` or a new file): assert it produces the exact
  legacy body for each `AiChatRouteError` category (unauthorized, forbidden,
  rate-limited, validation, upstream-timeout, upstream-unavailable), including
  `retryAfterSeconds` on the 429 case and the circuit-open 503 mapping.
  - *Requirement:* "Unified error sender preserves the ai-chat body shape";
    "Circuit-open surfaces as the ai-chat error envelope"

- [ ] **E3.** Verify the three inference-surface handlers (`src/routes/responses.ts`
  and its surfaces) are UNTOUCHED — `git diff develop -- src/routes/responses.ts`
  MUST be empty. The change converges ai-chat ONTO the shared primitives; it
  does NOT modify the inference surfaces.
  - *Requirement:* non-goal — "touching `responses.ts` or the three
    inference-surface handlers".
