## MODIFIED Requirements

### Requirement: Upstream requests SHALL retry on transient failures with backoff
The gateway SHALL retry upstream Chat Completions calls on transient HTTP errors (429, 502, 503) with configurable retry count and exponential backoff. Default SHALL be 0 retries (no retry). The retry configuration SHALL be applied **on both the chain execution path AND the direct-model non-chain path** — the gateway-level `max_retries` SHALL be threaded into the per-call `PerRequestOptions.maxRetries` for the direct-model `createCompletion` (non-stream) and `createCompletionStream` (stream) calls, reusing the same `ctx.config.maxRetries` value the chain executor receives as `gatewayMaxRetries`. The mechanism SHALL be the per-request `PerRequestOptions.maxRetries` (resolved by `resolveRequestOptions` into the SDK's `RequestOptions.maxRetries`), NOT a constructor-level client `maxRetries`, because the upstream client cache is keyed by `baseUrl::apiKey::upstreamSurface` and per-call retry MUST NOT be pinned into a cached client. The gateway SHALL rely on the SDK's built-in transient-error classification (429/5xx/timeout) for the direct-model path; the gateway SHALL NOT add a parallel retry wrapper around the SDK on the direct path (the chain path's retry classification stays in the chain executor, untouched).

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

#### Scenario: Direct-model non-stream path applies `max_retries`
- **WHEN** a direct-model (non-chain) non-streaming request is dispatched and the gateway `max_retries` is set to N > 0
- **THEN** the gateway SHALL pass `maxRetries: N` as a per-call `PerRequestOptions.maxRetries` to `createCompletion`, so the SDK retries transient failures on the direct-model path (the chain path already threads `gatewayMaxRetries`; the direct path no longer omits it)

#### Scenario: Direct-model stream path applies `max_retries`
- **WHEN** a direct-model (non-chain) streaming request is dispatched and the gateway `max_retries` is set to N > 0
- **THEN** the gateway SHALL pass `maxRetries: N` as a per-call `PerRequestOptions.maxRetries` to `createCompletionStream` (alongside the existing `timeoutMs`/`signal`/`abortController`), so the SDK retries transient failures on the direct-model streaming path

#### Scenario: Direct-model retry uses the SDK retry, not a gateway wrapper
- **WHEN** a transient upstream failure occurs on the direct-model path and `max_retries` > 0
- **THEN** the gateway SHALL rely on the OpenAI/Anthropic SDK's per-call `maxRetries` to perform the retry with the SDK's exponential backoff, and SHALL NOT wrap the SDK call in a separate gateway-level retry loop (which would mask the circuit breaker's short-circuit and double-emit the error counter)

## ADDED Requirements

### Requirement: A per-model circuit breaker SHALL short-circuit upstream calls after consecutive transient failures
The gateway SHALL maintain a per-model circuit breaker in the upstream transport layer, keyed by the model identity (`${baseUrl}::${upstreamSurface}::${upstreamModel}`), so that one provider's outage does not trip another provider's breaker and a single model's failures do not trip a sibling model. The breaker SHALL track consecutive transient failures and transition through three states — **closed** (normal: requests pass through), **open** (short-circuit: requests are rejected immediately without invoking the upstream SDK), and **half-open** (probe: a single request is allowed through to test recovery). The breaker SHALL be consulted by every upstream `createCompletion`/`createCompletionStream` call boundary, so both the direct-model path and the chain execution path benefit uniformly.

A "transient failure" for breaker purposes SHALL be a mapped upstream error with HTTP status 429, 502, 503, or 504 (including `UpstreamTimeoutError`); non-transient statuses (4xx other than 429) SHALL NOT count toward the failure threshold (a 400/401/403 is a client/config problem, not a provider-health problem). The failure classification SHALL use the mapped error produced by `createUpstreamErrorMapper` (the same classification the client surfaces), NOT the raw SDK error. A success SHALL reset the consecutive-failure count to 0.

The breaker's failure threshold (`circuit_breaker_failure_threshold`, default 5) and cooldown duration (`circuit_breaker_cooldown_ms`, default 30000ms) SHALL be configurable. The breaker state SHALL be in-memory and per-process (no persistence across restarts, no cross-instance coordination — parity with the in-memory rate limiter and token store).

#### Scenario: Closed state passes requests through
- **WHEN** a model's breaker is in the closed state and a request arrives
- **THEN** the gateway SHALL pass the request through to the upstream SDK call normally

#### Scenario: Consecutive transient failures open the breaker
- **WHEN** a model's breaker is closed and `circuit_breaker_failure_threshold` consecutive transient failures occur against that model
- **THEN** the breaker SHALL transition to the open state and record the open timestamp

#### Scenario: Success resets the failure count
- **WHEN** a model's breaker is closed with a non-zero consecutive-failure count and an upstream call succeeds
- **THEN** the breaker SHALL reset the consecutive-failure count to 0 (the threshold is not reached by interleaved successes)

#### Scenario: Non-transient failure does not count toward the threshold
- **WHEN** an upstream call fails with a non-transient status (e.g. 400, 401, 403)
- **THEN** the breaker SHALL NOT increment the consecutive-failure count (only 429/502/503/504 and timeouts count)

#### Scenario: Open state short-circuits without consuming the timeout
- **WHEN** a model's breaker is open and a request arrives
- **THEN** the gateway SHALL reject the call immediately WITHOUT invoking the upstream SDK or consuming the full `request_timeout_ms`, raising an `UpstreamCircuitOpenError` (HTTP 503) so a downed provider no longer hangs every request

#### Scenario: Open state transitions to half-open after cooldown
- **WHEN** a model's breaker is open and the `circuit_breaker_cooldown_ms` has elapsed since the open timestamp
- **THEN** the breaker SHALL transition to the half-open state and allow exactly ONE probe request through to the upstream SDK

#### Scenario: Half-open probe success closes the breaker
- **WHEN** a model's breaker is half-open and the single probe request succeeds
- **THEN** the breaker SHALL transition to the closed state (failure count reset)

#### Scenario: Half-open probe failure re-opens the breaker
- **WHEN** a model's breaker is half-open and the single probe request fails with a transient error
- **THEN** the breaker SHALL transition back to the open state for the full cooldown duration

#### Scenario: Half-open concurrent requests short-circuit
- **WHEN** a model's breaker is half-open and a probe is already in flight and a concurrent request arrives
- **THEN** the concurrent request SHALL be short-circuited (HTTP 503) like an open-state request, so only one probe tests the recovering upstream (no thundering herd)

#### Scenario: Breaker is keyed by model identity, not request identity
- **WHEN** model A on provider X is failing repeatedly and model B on provider Y is healthy
- **THEN** the gateway SHALL open model A's breaker without opening model B's breaker (breakers are independent per `${baseUrl}::${upstreamSurface}::${upstreamModel}`)

### Requirement: A circuit-open error SHALL surface as HTTP 503 with a Retry-After header and SHALL still emit the upstream error counter
When the circuit breaker is open (or half-open with a probe in flight), the gateway SHALL raise `UpstreamCircuitOpenError` — a gateway-side error (a `GatewayError` subclass, NOT an `UpstreamHttpError`, because there is no upstream response to wrap) — surfaced as HTTP 503 ("Service Unavailable") with a `Retry-After` header indicating the remaining cooldown in seconds. A circuit-open 503 is distinct from a timeout 504 (the breaker did NOT wait) and from a connection 502 (the breaker short-circuited before attempting the connection).

Because the circuit-open path short-circuits before the SDK call and therefore before `createUpstreamErrorMapper` runs, the gateway SHALL still increment `gateway_upstream_errors_total` with `error_kind="circuit_open"` and `status_class="5xx"` at the short-circuit point, so an operator's alert on the error counter continues to fire during a provider outage (the counter does not go silent when the breaker opens). This `circuit_open` value is an additive `error_kind` label value on the existing counter, not a new metric.

#### Scenario: Circuit-open surfaces as 503, not 502 or 504
- **WHEN** the breaker is open and a request is short-circuited
- **THEN** the gateway SHALL return HTTP 503 (not 502, 504, or 408) with a `Retry-After` header, distinguishing "temporarily short-circuited by the breaker" from an upstream connection error (502) and a timeout (504)

#### Scenario: Circuit-open emits the error counter
- **WHEN** the breaker short-circuits a request
- **THEN** the gateway SHALL increment `gateway_upstream_errors_total` with `error_kind="circuit_open"` and `status_class="5xx"`, so the counter remains the single source of upstream-failure truth across the open/closed transition

### Requirement: The chain executor SHALL treat a circuit-open error as retryable and advance to the next model
When a chain execution encounters an `UpstreamCircuitOpenError` for a model, the chain executor SHALL treat it as a retryable condition (advance to the next model in the chain) rather than a terminal failure, so a circuit-open model is skipped WITHOUT consuming its full per-model timeout. The `UpstreamCircuitOpenError` SHALL be carved out of the chain's non-retryable `GatewayError` fallback in `isRetryableForChain` (an explicit `instanceof UpstreamCircuitOpenError → retryable` check before the `GatewayError → non-retryable` fallback), because `UpstreamCircuitOpenError` is a `GatewayError` subclass that would otherwise be classified non-retryable. A circuit-open skip SHALL be recorded as a `ChainAttempt` with `outcome: "retryable-error"` (no new outcome value).

#### Scenario: Circuit-open model is skipped in a chain
- **WHEN** a chain execution attempts a model whose breaker is open
- **THEN** the chain executor SHALL advance to the next model in the chain without invoking the open model's upstream SDK call or consuming its full timeout, recording the skip as a retryable attempt

#### Scenario: Circuit-open does not terminate the chain
- **WHEN** an `UpstreamCircuitOpenError` is raised mid-chain
- **THEN** the chain SHALL NOT terminate (the `GatewayError` non-retryable fallback does not apply to `UpstreamCircuitOpenError`); the chain advances or, if no models remain, raises `ChainExhaustedError`
