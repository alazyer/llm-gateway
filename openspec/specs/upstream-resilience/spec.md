# upstream-resilience Specification

## Purpose
TBD - created by archiving change robustness-hardening. Update Purpose after archive.

## Requirements

### Requirement: Upstream requests SHALL time out after a configurable duration
The gateway SHALL enforce a configurable request timeout on all upstream Chat Completions calls (both stream and non-stream, in both the non-chain and chain execution paths). Default timeout SHALL be 30 seconds. The resolved timeout SHALL be computed with 3-level precedence — per-model-in-chain `timeout_ms` → chain-level `timeout_ms` → gateway `request_timeout_ms` — via the existing `resolveEffectiveSettings` resolution, and the resolved value SHALL be threaded through to the upstream SDK call as the per-call `timeout` (OpenAI SDK `RequestOptions.timeout`), not merely resolved and discarded.

#### Scenario: Non-stream request exceeds timeout
- **WHEN** an upstream non-stream request does not respond within the resolved `request_timeout_ms`
- **THEN** the gateway SHALL abort the request and return a 504 Gateway Timeout error to the client

#### Scenario: Stream request exceeds timeout for initial response
- **WHEN** an upstream stream request does not produce the first chunk within the resolved `request_timeout_ms`
- **THEN** the gateway SHALL abort the upstream stream and return a 504 Gateway Timeout error to the client

#### Scenario: Stream stalls between chunks after the first chunk
- **WHEN** an upstream stream produces the first chunk but produces no further chunk within the resolved `request_timeout_ms` from the most recently received chunk
- **THEN** the gateway SHALL abort the upstream stream and return a 504 Gateway Timeout error to the client

#### Scenario: Timeout not configured defaults to 30s
- **WHEN** `request_timeout_ms` is not set in gateway configuration (and no per-model or chain-level override applies)
- **THEN** the gateway SHALL use a default timeout of 30000ms

#### Scenario: Per-model timeout override is honored
- **WHEN** a chain model entry sets `timeout_ms` to a value smaller than the gateway `request_timeout_ms`
- **THEN** the gateway SHALL enforce the per-model `timeout_ms` on that model's upstream call, overriding the gateway default

#### Scenario: Timeout surfaces as 504, not 502 or 503
- **WHEN** a timeout or stream stall is reached on any of the `/responses`, `/v1/chat/completions`, `/v1/messages`, or web `ai-chat` paths
- **THEN** the gateway SHALL return HTTP 504 (not 502, 503, or 408) for the stall/timeout condition, distinguishing it from an upstream connection-refused (502) and from upstream-unavailable (503)

#### Scenario: Non-stream timeout uses the SDK timeout, no watchdog
- **WHEN** a non-stream upstream `create()` call does not respond within the resolved `request_timeout_ms`
- **THEN** the gateway SHALL rely on the OpenAI SDK per-call `timeout` (`RequestOptions.timeout`) to abort the `fetch`, and SHALL surface the resulting `APIConnectionTimeoutError` as 504; no watchdog timer is armed (the watchdog exists only inside `createSseReadableStream`)

#### Scenario: Non-chain path applies the gateway timeout
- **WHEN** a non-chain streaming or non-stream request is dispatched and the gateway `request_timeout_ms` is set
- **THEN** the gateway SHALL pass the resolved timeout as a per-call `PerRequestOptions.timeoutMs` to the upstream client, so the SDK default (600000ms) does not apply

#### Scenario: Web ai-chat timeout pass-through (no retry on initial-fetch timeout)
- **WHEN** an initial-fetch upstream timeout occurs on the web `ai-chat` path (`src/routes/ai-chat.ts`), whose `createCompletionStream(upstreamRequest)` call currently passes no options arg
- **THEN** the gateway SHALL pass `{ timeoutMs, signal }` as the third argument to `createCompletionStream`; the resulting `UpstreamTimeoutError(504)` is an `UpstreamHttpError` whose `statusText` is `"Upstream Timeout"` (not `"APIConnectionTimeoutError"`), so it no longer matches ai-chat's `isConnectionFailure` string gate and SHALL pass through immediately via the `error instanceof UpstreamHttpError && !isConnectionFailure` branch as HTTP 504 (no retry on an initial-fetch timeout). ai-chat's stream consumer is `drainSseStream` (a `while (true)` reader), a distinct emission path from `/responses`'s `Readable.from` consumer, and a stall/abort there SHALL surface as 504 rather than a partial-delta frame.

### Requirement: Upstream requests SHALL retry on transient failures with backoff
The gateway SHALL retry upstream Chat Completions calls on transient HTTP errors (429, 502, 503) with configurable retry count and exponential backoff. Default SHALL be 0 retries (no retry).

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

### Requirement: Streaming responses SHALL abort upstream on client disconnect
The gateway SHALL detect client disconnect during streaming and abort the upstream connection to release resources. The gateway SHALL create an `AbortController` per streaming upstream call and share its `signal` between the upstream SDK call and the downstream `ReadableStream` consumer. On client disconnect (detected via the Fastify `request.raw` `'close'` event, or the equivalent reply-lifecycle signal), the gateway SHALL invoke `controller.abort()`, which SHALL cancel the upstream `ReadableStream` reader (the consumer's `reader.cancel()` is invoked, not merely `reader.releaseLock()`). This applies to both the non-chain streaming path and the chain streaming execution path.

**Abort-vs-`catch` trace (load-bearing).** When `controller.abort()` fires mid-stream, the in-loop `reader.read()` rejects and the throw propagates out of the SDK stream's async iterator into `createSseReadableStream`'s `for await` loop. On the **non-chain `/responses` path**, that throw is caught by `createSseReadableStream`'s partial-delta-preserving `catch` and is converted into a graceful error frame + `[DONE]` + `controller.close()`. This is **acceptable** for the non-chain path: the client is already gone, so the downstream emission shape is secondary — the abort's primary effect is cancelling the upstream `fetch` so provider tokens stop. The gateway SHALL NOT treat the error-frame close on disconnect as a 504 (it is a clean close, not a timeout). On the **chain path**, the abort-driven throw SHALL surface as a thrown error (not an error frame) so the chain reader's own `catch`/`finally` at `chain-executor.ts` runs `reader.cancel()` and the chain does not advance — the chain `catch` SHALL distinguish an abort from a partial-delta error and re-throw/break rather than emit an SSE error event and continue.

#### Scenario: Client disconnects mid-stream
- **WHEN** the client connection closes while the upstream is still streaming
- **THEN** the gateway SHALL abort the upstream `ReadableStream` reader (cancel, not just release the lock) and release all upstream resources promptly

#### Scenario: Non-chain disconnect aborts the upstream fetch; emission shape is secondary
- **WHEN** the client disconnects mid-stream on the non-chain `/responses` path (consumed via `Readable.from(translateStream(...))`)
- **THEN** the gateway SHALL abort the upstream `fetch` (provider tokens stop); the abort-driven throw reaching `createSseReadableStream`'s `catch` and closing cleanly is acceptable (the client is gone), and SHALL NOT be surfaced as a 504

#### Scenario: Client stays connected through full stream
- **WHEN** the client receives the full streaming response
- **THEN** the gateway SHALL complete the stream normally without premature abort, and the disconnect `AbortController` SHALL never fire

#### Scenario: Chain path aborts the current model's upstream on client disconnect
- **WHEN** the client disconnects during a chain streaming execution (mid model-attempt)
- **THEN** the gateway SHALL abort the in-flight model's upstream stream reader (the abort surfaces as a thrown error so the chain `finally` runs `reader.cancel()`) and SHALL NOT advance to the next model in the chain

#### Scenario: Abort on disconnect stops provider token usage
- **WHEN** the client disconnects and the upstream abort fires
- **THEN** the upstream `fetch` SHALL be cancelled so the provider stops generating, rather than the gateway continuing to pull and discard chunks until the upstream closes on its own

### Requirement: A stream-stall watchdog SHALL abort stalled upstream streams
The gateway SHALL arm a watchdog timer inside the upstream SSE `ReadableStream` (`createSseReadableStream`) that aborts the upstream stream when no chunk is received within the resolved timeout. The watchdog SHALL set an initial deadline for the first chunk and reset the deadline on each subsequently received chunk, so both first-chunk stalls and inter-chunk stalls are caught. The watchdog SHALL be cleared on normal stream completion and on any abort (client-disconnect or error). When the watchdog fires, the gateway SHALL surface a `UpstreamTimeoutError` carrying HTTP status 504 (a subclass of `UpstreamHttpError` so existing error renderers produce a 504 response) rather than mapping the stall to 502 or 503.

The watchdog applies **only inside `createSseReadableStream` (the streaming path)**. The non-stream timeout is enforced solely by the OpenAI SDK per-call `timeout` (`RequestOptions.timeout`) set in `resolveRequestOptions`, and surfaces via the `APIConnectionTimeoutError` → 504 mapping; no watchdog is armed in a non-streaming `create()` context (where `createSseReadableStream` is not called).

**Control-flow ordering (load-bearing for 504).** The watchdog, on firing, SHALL break the `for await` loop and call `controller.error(new UpstreamTimeoutError(...))` on a path that **bypasses the existing partial-delta-preserving `catch`** (`createSseReadableStream`'s `catch` block, which converts any throw from the loop into a graceful SSE error frame + `[DONE]` + `controller.close()`). If the watchdog's error were caught by that `catch`, the stall would be swallowed into a partial-delta error frame and a clean close, and 504 would never surface. The watchdog SHALL therefore set a `stalled` flag, `clearTimeout` the timer, break the loop, and `controller.error(...)` from a position the error-frame `catch` does not wrap (or equivalently restructure the loop so a watchdog-driven error is distinguished from a mid-stream SDK throw and is not caught by the partial-delta path).

#### Scenario: Watchdog aborts a first-chunk stall
- **WHEN** the upstream stream is opened but produces no chunk within the resolved timeout
- **THEN** the gateway SHALL abort the upstream stream and the request SHALL fail with a 504 Gateway Timeout

#### Scenario: Watchdog aborts an inter-chunk stall
- **WHEN** the upstream stream produces a chunk, then produces no further chunk within the resolved timeout measured from the last received chunk
- **THEN** the gateway SHALL abort the upstream stream and the request SHALL fail with a 504 Gateway Timeout

#### Scenario: Watchdog stall surfaces 504, not a partial-delta error frame
- **WHEN** the watchdog fires on a stalled stream on the non-chain `/responses` path (consumed via `reply.send(Readable.from(translateStream(...)))`)
- **THEN** the watchdog's `UpstreamTimeoutError` SHALL reach the route's `catch` and be routed through `sendError` (→ 504), and SHALL NOT be caught by `createSseReadableStream`'s partial-delta error-frame `catch` (which would emit a graceful error frame + `[DONE]` + clean close and never surface 504)

#### Scenario: Watchdog is cleared on normal completion
- **WHEN** the upstream stream completes normally (sends `[DONE]` and closes) within the timeout
- **THEN** the watchdog timer SHALL be cleared and no 504 SHALL be raised

#### Scenario: Watchdog does not fire while chunks arrive within the deadline
- **WHEN** chunks arrive at intervals each shorter than the resolved timeout
- **THEN** the gateway SHALL NOT abort the stream and SHALL forward all chunks to the client
