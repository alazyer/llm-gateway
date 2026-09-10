# Tasks — ai-chat-pipeline-convergence

> **Status: ALL TASKS COMPLETE.** All Stage A–D tasks are implemented and the
> Stage E acceptance gate passes (76 test files, 1209 tests, 9 skipped — all
> ai-chat tests pass unchanged). Commit history:
> - `82663f6` — re-home `AiChatRouteError` + add unified `"ai-chat"` error builder (A1, A2)
> - `121ba9b` — adopt unified `sendRouteError`; delete private sender (A3)
> - `10e949b` — migrate rate limiter to shared `createIpRateLimiter` (B1, B2)
> - `b553a58` — delegate model resolution to shared `findConfiguredModel` (D1)
> - `0412c69` — rename `MAX_TRANSIENT_RETRIES` to `AI_CHAT_MAX_RETRIES` (C1)
> - `c08b031` — retire `callChatCompletionsWithRetry`; SDK retry + retryCount (C2, C3, C4)
> - `fbfbfc7` — fix disconnect abort (deferred-arm) regression (C2 fix)

Ordered implementation work. Each task cites the requirement it satisfies and
the target file(s). The acceptance gate is that `tests/ai-chat-routes.test.ts`,
`tests/ai-chat-lifecycle.test.ts`, `tests/web-ai-chat-*.test.ts`,
`tests/ai-chat-error-format.test.ts`, and `tests/ai-chat-rate-limit.test.ts`
pass **unchanged** (all pass — 76 test files, 1209 tests, 9 skipped).

## Stage A — Unified error sender adoption (web-ai-chat-production: MODIFIED)

- [x] **A1.** Re-home `AiChatRouteError` from `src/routes/ai-chat.ts` to
  `src/errors.ts` as a `GatewayError` subclass (`errors.ts:91`), preserving its
  `(statusCode, code, message, options?)` constructor and its fields
  (`statusCode`, `code`, `retryable`, `retryCount`, `errorClass`), AND **add a
  `retryAfterSeconds?: number` field** (`errors.ts:95`) so the 429 rate-limit
  response can carry it through the unified sender. Update the import in
  `ai-chat.ts:14`.
  - *Files:* `src/errors.ts`, `src/routes/ai-chat.ts`
  - *Commit:* `82663f6`
  - *Requirement:* "Unified error sender preserves the ai-chat body shape"

- [x] **A2.** Add `"ai-chat"` to the `ErrorFormat` union (`error-senders.ts:28`)
  and add a `formatAiChatError(info: ErrorCategory, requestId?)` builder
  (`error-senders.ts:362`) that emits the exact legacy body
  `{ error: { code, message, retryable, requestId, retryCount, errorClass } }`
  and includes `retryAfterSeconds` ONLY when the error carries it (the 429
  case) — so non-429 bodies stay byte-identical with no extra key. Extend
  `classifyError` with a dedicated `instanceof AiChatRouteError` branch
  (`error-senders.ts:155`, BEFORE the `RouteError` branch at
  `error-senders.ts:172`) producing an `ai-chat-route` category that carries
  the error's `code`/`message`/`retryable`/`retryCount`/`errorClass` (and
  `retryAfterSeconds` when present). Extend `ErrorCategory` with the
  ai-chat-specific fields. Wire `"ai-chat"` into the `builder` selection in
  `sendRouteError` (`error-senders.ts:445-452`).
  - *Files:* `src/routes/error-senders.ts`
  - *Commit:* `82663f6`
  - *Requirement:* "Unified error sender preserves the ai-chat body shape";
    "Circuit-open surfaces as the ai-chat error envelope"

- [x] **A3.** Replace ai-chat's private `sendRouteError` (deleted) with calls to
  the unified `sendRouteError(reply, error, request.log, "ai-chat", requestId)`
  at every existing error-send site in `ai-chat.ts`. The 429 rate-limit branch
  (`ai-chat.ts:929-940`) throws an `AiChatRouteError(429, "RATE_LIMITED", ...,
  { retryable: true, retryCount: 0, errorClass: "RATE_LIMITED", retryAfterSeconds })`
  and routes it through the unified sender. The private `sendRouteError` and
  `toErrorPayload` are deleted; `toSseErrorPayload` (`ai-chat.ts:775`) is kept
  for the SSE stream-error path (byte-identical to the legacy `toErrorPayload`
  mapping).
  - *Files:* `src/routes/ai-chat.ts`
  - *Commit:* `121ba9b`
  - *Requirement:* "Unified error sender preserves the ai-chat body shape"

## Stage B — Shared rate limiter adoption (gateway-auth-hardening: ADDED)

- [x] **B1.** Replace `userRateWindows` + `enforceRateLimit` (both deleted) with
  a `createIpRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, maxRequests:
  RATE_LIMIT_MAX_REQUESTS, maxEntries: options.config.rateLimitMapMaxEntries })`
  instance (`ai-chat.ts:841`) scoped to the `aiChatRoutes` plugin closure. Call
  `rateLimiter.check(userId, nowMillis())` at `ai-chat.ts:913`.
  - *Files:* `src/routes/ai-chat.ts`
  - *Commit:* `10e949b`
  - *Requirement:* "ai-chat limiter uses the shared primitive with bounded
    eviction"; "ai-chat limiter budget and window are preserved"

- [x] **B2.** Tests asserting the ai-chat limiter evicts under `x-user-id`
  churn and that the 429 body (`RATE_LIMITED` + `retryAfterSeconds`) and the
  `rate_limited` audit event are unchanged are in `tests/ai-chat-rate-limit.test.ts`.
  - *Files:* `tests/ai-chat-rate-limit.test.ts`
  - *Commit:* `10e949b`
  - *Requirement:* "ai-chat limiter uses the shared primitive with bounded
    eviction"; "ai-chat limiter stays independent of the gateway per-token limiter"

## Stage C — Retry retirement (upstream-resilience: MODIFIED)

- [x] **C1.** Rename `MAX_TRANSIENT_RETRIES` to `AI_CHAT_MAX_RETRIES`
  (`ai-chat.ts:46`, value unchanged: 2). Thread it as
  `PerRequestOptions.maxRetries: AI_CHAT_MAX_RETRIES` on the direct
  `client.createCompletion` / `createCompletionStream` calls inside
  `performUpstreamCall` (`ai-chat.ts:652-656`). This is the ai-chat surface's
  owned retry budget, independent of `ctx.config.maxRetries`.
  - *Files:* `src/routes/ai-chat.ts`
  - *Commit:* `0412c69`
  - *Requirement:* "Web ai-chat path applies max_retries per-call (parity)";
    "Web ai-chat observable retry budget is preserved"

- [x] **C2.** Delete `callChatCompletionsWithRetry` (deleted) and replace the
  call sites with `performUpstreamCall` (`ai-chat.ts:603-731`), which calls
  `client.createCompletion` / `client.createCompletionStream` directly with
  `{ timeoutMs, maxRetries: AI_CHAT_MAX_RETRIES, signal }` as
  `PerRequestOptions` (`ai-chat.ts:652-656`), wrapped in a `try/catch`
  (`ai-chat.ts:674-730`) that derives `retryCount` for audit telemetry and
  maps the thrown `UpstreamHttpError` / `UpstreamCircuitOpenError` into the
  legacy ai-chat error envelope via the unified sender. The
  `disconnectController.signal` is forwarded (armed after the SDK call
  resolves at `ai-chat.ts:664,672`).
  - *Files:* `src/routes/ai-chat.ts`
  - *Commit:* `c08b031` (plus `fbfbfc7` for the deferred-arm disconnect fix)
  - *Requirement:* "Web ai-chat path applies max_retries per-call (parity)";
    "Web ai-chat timeout pass-through is preserved without a hand-rolled loop"

- [x] **C3.** Implement `retryCount` derivation for audit telemetry so the
  terminal `retryCount: 2` observable contract is preserved. `retryCount` is
  NOT observable on the thrown error anywhere — so the `try/catch` inside
  `performUpstreamCall` (`ai-chat.ts:674-730`) is the SOLE mechanism. The
  deterministic contract: `retryCount = AI_CHAT_MAX_RETRIES` (= 2) on terminal
  transient failure (derived via `isTransientUpstreamStatus(error.statusCode)`
  at `ai-chat.ts:699`), `retryCount = 0` on non-retried failures (4xx-other-
  than-429, 504 timeout pass-through, circuit-open at `ai-chat.ts:681`).
  - *Files:* `src/routes/ai-chat.ts`
  - *Commit:* `c08b031`
  - *Requirement:* "Web ai-chat observable retry budget is preserved";
    "Retry budget is preserved on terminal transient failure"

- [x] **C4.** **KEEP `parseUpstreamError`** (`ai-chat.ts:262`) as the
  source-of-truth status→code mapping consumed by the `"ai-chat"` format
  builder / the `classifyError` ai-chat branch. The mapping, the early-returns,
  and the message-extraction eligibility are all load-bearing and reproduced
  verbatim — see the `parseUpstreamError` mapping table in `design.md`
  (Decision 4). `isTransientUpstreamStatus` (`ai-chat.ts:249`) and
  `classifyNetworkFailure` (`ai-chat.ts:302`) are **also retained** as
  classification helpers consumed by `parseUpstreamError` (`ai-chat.ts:265`)
  and `performUpstreamCall` (`ai-chat.ts:699,702,724`).
  - *Files:* `src/routes/ai-chat.ts`, `src/routes/error-senders.ts`
  - *Commit:* `c08b031` (classification helpers retained, not retired)
  - *Requirement:* "Unified error sender preserves the ai-chat body shape"

## Stage D — Model resolution delegation (web-ai-chat-production: ADDED)

- [x] **D1.** Replace the inline `findActive` closure (deleted) with
  `findConfiguredModel(config, name)` from `src/routes/model-resolution.ts`
  (`ai-chat.ts:441`), wrapped in a `findRoutable` closure (`ai-chat.ts:437-446`)
  that gates on `matched.status !== "inactive"`. Keep the session-precedence
  wrapper (`sessionModel ?? clientModel ?? config.defaultModel`), the
  `{ model, stampedModel }` return shape, the `AiChatRouteError` throws (503 on
  no configured/active model, 400 on an unroutable requested model), the
  default→first-active fallback (`ai-chat.ts:461-463`), and the mid-session
  model-switch logic unchanged.
  - *Files:* `src/routes/ai-chat.ts`
  - *Commit:* `b553a58`
  - *Requirement:* "Model resolution delegates lookup to the shared primitive";
    "Unroutable model still surfaces as ai-chat VALIDATION_ERROR"

## Stage E — Verification (acceptance gate)

- [x] **E1.** Run the full ai-chat test suite:
  `pnpm test -- ai-chat-routes ai-chat-lifecycle web-ai-chat-stream
  web-ai-chat-model-resolution web-ai-chat-multimodal web-ai-chat-history
  web-ai-chat-multimodal-composer ai-chat-error-format ai-chat-rate-limit`.
  All pass — 76 test files, 1209 tests, 9 skipped. The retry-count tests
  (`fetchMock` 3×, `retryCount: 2`) and the rate-limit test
  (`retryAfterSeconds`, `RATE_LIMITED` body) are the load-bearing assertions.
  - *Requirement:* all modified/added scenarios — the test suite IS the
    acceptance gate.

- [x] **E2.** Tests for the `"ai-chat"` format builder are in
  `tests/ai-chat-error-format.test.ts`: assert it produces the exact legacy
  body for each `AiChatRouteError` category (unauthorized, forbidden,
  rate-limited, validation, upstream-timeout, upstream-unavailable), including
  `retryAfterSeconds` on the 429 case and the circuit-open 503 mapping.
  - *Requirement:* "Unified error sender preserves the ai-chat body shape";
    "Circuit-open surfaces as the ai-chat error envelope"

- [x] **E3.** The three inference-surface handlers (`src/routes/responses.ts`
  and its surfaces) are UNTOUCHED — `git diff develop -- src/routes/responses.ts`
  is empty. The change converges ai-chat ONTO the shared primitives; it does
  NOT modify the inference surfaces.
  - *Requirement:* non-goal — "touching `responses.ts` or the three
    inference-surface handlers".
