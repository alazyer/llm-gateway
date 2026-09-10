## MODIFIED Requirements

### Requirement: Upstream requests SHALL retry on transient failures with backoff

The gateway SHALL retry upstream Chat Completions calls on transient HTTP errors (429, 502, 503) with configurable retry count and exponential backoff. Default SHALL be 0 retries (no retry).

**Convergence (web ai-chat path — implemented):** the web `ai-chat` path
(`src/routes/ai-chat.ts`) retires its hand-rolled
`callChatCompletionsWithRetry` loop (replaced by `performUpstreamCall` at
`ai-chat.ts:603`) and SHALL rely on the SDK's built-in transient retry +
exponential backoff plus the per-model circuit breaker already consulted inside
`ChatCompletionsClient.createCompletion` / `createCompletionStream` — the same
SDK-retry-and-breaker mechanism the inference surfaces use (parity is "SDK retry
+ circuit breaker, no hand-rolled loop", NOT "shares the
`ctx.config.maxRetries` knob"). The ai-chat `ChatCompletionsClient` is
constructed with `maxRetries: 0` (`ai-chat.ts:868`); the per-call
`PerRequestOptions.maxRetries` SHALL override that instance default per request,
exactly as `resolveRequestOptions` already honors
`options?.maxRetries ?? instanceMaxRetries`.

**Retry-budget mechanism (load-bearing for behavior preservation).** The
ai-chat path SHALL thread a **surface-owned** per-call
`PerRequestOptions.maxRetries` equal to `AI_CHAT_MAX_RETRIES` (= 2, `ai-chat.ts:46`,
the renamed `MAX_TRANSIENT_RETRIES`), NOT `ctx.config.maxRetries`. This is
normative and non-optional: the existing ai-chat tests
(`ai-chat-routes.test.ts`) assert an observable budget of 3 upstream attempts
(1 + 2 retries) and a terminal `retryCount: 2` on transient failure, with the
path's `baseConfig()` setting `maxRetries: 0`. Threading
`ctx.config.maxRetries` (= 0 in the tests, and the documented gateway default)
would produce a single attempt and regress the `toHaveBeenCalledTimes(3)` /
`retryCount: 2` acceptance gate. The surface-owned `AI_CHAT_MAX_RETRIES = 2`
preserves the status-quo observable budget (today's hand-rolled loop ignored
`ctx.config.maxRetries` and used `MAX_TRANSIENT_RETRIES = 2`; Decision 4a in
`design.md` preserves this divergence deliberately rather than regressing
ai-chat's default resilience). The transient classification (retry on
429/5xx/connection errors; do not retry on 4xx other than 429) SHALL match the
SDK's classification (which the hand-rolled loop already mirrored).

**Classification helpers retained.** `isTransientUpstreamStatus`
(`ai-chat.ts:249`) and `classifyNetworkFailure` (`ai-chat.ts:302`) are
**retained** as classification helpers consumed by `parseUpstreamError`
(`ai-chat.ts:262`) for the status→code→`retryable` mapping and by
`performUpstreamCall` (`ai-chat.ts:699,702,724`) for `retryCount` derivation
and connection-failure classification. They are NOT retired — they serve as the
single source of truth for the ai-chat surface's error taxonomy.

The ai-chat timeout pass-through (no retry on an initial-fetch timeout
surfacing as 504) SHALL be preserved: with the loop retired, an
`UpstreamTimeoutError` (504) raised inside the client SHALL surface to
`performUpstreamCall`'s catch as an `UpstreamHttpError` and SHALL be returned
(`ai-chat.ts:713-719`) so the route's existing `parseUpstreamError` handling
builds the terminal envelope, without a hand-rolled retry loop re-attempting
it. (The SDK does not retry a 504 surfaced by the gateway's own timeout
watchdog; the SDK retries only on transient HTTP status codes and connection
errors it observes from the upstream.)

#### Scenario: 429 rate-limit triggers retry
- **WHEN** upstream returns HTTP 429 and `max_retries` > 0
- **THEN** the gateway SHALL retry the request after backoff delay without forwarding the 429 to the client

#### Scenario: 502/503 triggers retry
- **WHEN** upstream returns HTTP 502 or 503 and `max_retries` > 0
- **THEN** the gateway SHALL retry the request after backoff delay

#### Scenario: All retries exhausted
- **WHEN** all retry attempts fail
- **THEN** the gateway SHALL return the last upstream error to the client

#### Scenario: Retries not configured
- **WHEN** `max_retries` is not set or is 0
- **THEN** the gateway SHALL not retry and SHALL forward the upstream error immediately

#### Scenario: Web ai-chat path applies a surface-owned max_retries per-call (SDK retry + breaker, no hand-rolled loop)
- **WHEN** the web `ai-chat` path dispatches a `createCompletion` or `createCompletionStream` call via `performUpstreamCall`
- **THEN** the call SHALL receive `PerRequestOptions.maxRetries` equal to the surface-owned `AI_CHAT_MAX_RETRIES` (= 2, overriding the client constructor's `maxRetries: 0`), NOT `ctx.config.maxRetries`, so the ai-chat path gains the same SDK-retry-and-circuit-breaker behavior the inference surfaces have while preserving its owned retry budget

#### Scenario: Web ai-chat observable retry budget is preserved
- **WHEN** every upstream attempt for a single ai-chat user message fails with a transient error (429/503/connection failure)
- **THEN** the total upstream call count SHALL be 3 (1 initial + 2 retries) and the terminal failure SHALL carry `retryCount: 2`, preserving the current observable budget after the hand-rolled loop is retired

#### Scenario: Web ai-chat timeout pass-through is preserved without a hand-rolled loop
- **WHEN** an initial-fetch upstream timeout occurs on the web `ai-chat` path after the hand-rolled loop is retired
- **THEN** the `UpstreamTimeoutError(504)` SHALL surface to the handler as an `UpstreamHttpError` and SHALL be mapped to the legacy ai-chat error envelope as HTTP 504 without re-attempting (the SDK does not retry a gateway-watchdog 504)
