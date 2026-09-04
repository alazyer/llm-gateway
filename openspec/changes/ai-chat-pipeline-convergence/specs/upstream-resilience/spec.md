## MODIFIED Requirements

### Requirement: Upstream requests SHALL retry on transient failures with backoff

The gateway SHALL retry upstream Chat Completions calls on transient HTTP errors (429, 502, 503) with configurable retry count and exponential backoff. Default SHALL be 0 retries (no retry).

**Convergence (web ai-chat path):** the web `ai-chat` path
(`src/routes/ai-chat.ts`) SHALL apply `max_retries` to its
`createCompletion` / `createCompletionStream` calls via per-call
`PerRequestOptions.maxRetries` threaded from `ctx.config.maxRetries`, mirroring
the direct-model path in `request-pipeline.ts` (`request-pipeline.ts:754,820`).
The ai-chat path SHALL retire its hand-rolled `callChatCompletionsWithRetry`
loop and SHALL rely on the SDK's built-in transient retry + exponential
backoff (the same mechanism the inference surfaces use) plus the per-model
circuit breaker already consulted inside `ChatCompletionsClient`. The
ai-chat `ChatCompletionsClient` is currently constructed with
`maxRetries: 0` (`ai-chat.ts:883`); the per-call `maxRetries` SHALL override
that instance default per request, exactly as `resolveRequestOptions` already
honors `options?.maxRetries ?? instanceMaxRetries`.

**Retry-budget reconciliation (load-bearing for behavior preservation).** The
existing ai-chat tests (`ai-chat-routes.test.ts`) assert an observable budget
of 3 upstream attempts (1 + `MAX_TRANSIENT_RETRIES = 2`) and a terminal
`retryCount: 2` on transient failure, with the path's `baseConfig()` setting
`maxRetries: 0`. Retiring the hand-rolled loop and switching to SDK retry keyed
on `ctx.config.maxRetries` would, with `maxRetries: 0`, produce a single attempt
and break the acceptance gate. The reconciliation SHALL preserve the observable
budget by one of the normative mechanisms specified in the change's `design.md`
Decision 4 (the canonical mechanism: ai-chat threads a per-call `maxRetries`
resolved to `2` for its surface — either a dedicated ai-chat retry constant
threaded as `PerRequestOptions.maxRetries`, or a documented reconciliation of
the test `baseConfig` to `maxRetries: 2`). Whichever mechanism is chosen, the
observable contract — 3 upstream attempts / `retryCount: 2` on terminal
transient failure — SHALL be preserved, and the transient classification
(retry on 429/5xx/connection errors; do not retry on 4xx other than 429) SHALL
match the SDK's classification (which the hand-rolled loop already mirrored).

The ai-chat timeout pass-through (no retry on an initial-fetch timeout
surfacing as 504) SHALL be preserved: with the loop retired, an
`UpstreamTimeoutError` (504) raised inside the client SHALL surface to the
ai-chat handler as an `UpstreamHttpError` and SHALL be mapped by the
`"ai-chat"` format builder to the legacy envelope, without a hand-rolled retry
loop re-attempting it. (The SDK does not retry a 504 surfaced by the gateway's
own timeout watchdog; the SDK retries only on transient HTTP status codes and
connection errors it observes from the upstream.)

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

#### Scenario: Web ai-chat path applies max_retries per-call (parity with direct-model path)
- **WHEN** the web `ai-chat` path dispatches a `createCompletion` or `createCompletionStream` call
- **THEN** the call SHALL receive `PerRequestOptions.maxRetries` threaded from `ctx.config.maxRetries` (overriding the client constructor's `maxRetries: 0`), so the ai-chat path gains the same SDK retry behavior the inference surfaces have

#### Scenario: Web ai-chat observable retry budget is preserved
- **WHEN** every upstream attempt for a single ai-chat user message fails with a transient error (429/503/connection failure)
- **THEN** the total upstream call count SHALL be 3 (1 initial + 2 retries) and the terminal failure SHALL carry `retryCount: 2`, preserving the current observable budget after the hand-rolled loop is retired

#### Scenario: Web ai-chat timeout pass-through is preserved without a hand-rolled loop
- **WHEN** an initial-fetch upstream timeout occurs on the web `ai-chat` path after the hand-rolled loop is retired
- **THEN** the `UpstreamTimeoutError(504)` SHALL surface to the handler as an `UpstreamHttpError` and SHALL be mapped to the legacy ai-chat error envelope as HTTP 504 without re-attempting (the SDK does not retry a gateway-watchdog 504)
