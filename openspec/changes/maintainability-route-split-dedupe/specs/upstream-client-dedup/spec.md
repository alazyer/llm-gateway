## Purpose
Eliminate the triplication across the three native upstream transports (`ChatCompletionsClient`, `ResponsesClient`, `MessagesClient`), the 4× copy-pasted SSE response-header block, the four near-identical push/flush stream-driver generators, and the two divergent `isRecord` predicates. Each native transport delegates to shared helpers in `src/upstream/transport.ts` and `src/shared.ts`; no client defines its own copy. Pure deduplication — no behavior or API changes (the one externally observable delta, request-id header casing normalization, is a semantic no-op by RFC 9110 §5.1 and is scoped to the `ResponsesClient` path only).

## ADDED Requirements

### Requirement: The three native transports SHALL share a single error-mapper factory
The gateway SHALL provide a `createUpstreamErrorMapper(deps)` factory in `src/upstream/transport.ts` that produces the SDK-error → `UpstreamHttpError`/`UpstreamTimeoutError` mapping currently triplicated across the three native transports. Each native transport (`ChatCompletionsClient`, `ResponsesClient`, `MessagesClient`) SHALL delegate its `toUpstreamError` to this factory and SHALL NOT define its own inline mapping.

#### Scenario: The factory is parameterized by surface label and SDK error classes
- **WHEN** a native transport constructs its error mapper
- **THEN** the factory SHALL accept a per-surface log label (e.g. `"/chat/completions"`, `"/responses"`, `"/v1/messages"`) and the transport's own SDK error classes (`APIError`, `APIConnectionTimeoutError`)
- **AND** the produced mapper SHALL use those classes for the `instanceof` checks, preserving exact class identity per SDK

#### Scenario: Timeout errors map to 504 with the timeout branch preceding the APIError branch
- **WHEN** the shared mapper receives an `APIConnectionTimeoutError` (or an `Error` whose `constructor.name` is `"APIConnectionTimeoutError"` across SDK/module boundaries)
- **THEN** it SHALL raise `UpstreamTimeoutError` (HTTP 504) with the stable label `"Upstream Timeout"`
- **AND** the timeout detection SHALL precede the generic `APIError` branch so a timeout is never surfaced as 502

#### Scenario: API errors preserve the upstream status and concrete error type name
- **WHEN** the shared mapper receives an `APIError`
- **THEN** it SHALL raise `UpstreamHttpError` carrying `error.status ?? 502`
- **AND** SHALL use `error.constructor.name` (not `error.name`) as the status-text label, so callers distinguish connection failures from real upstream HTTP responses

#### Scenario: Non-SDK errors surface as a generic reach failure
- **WHEN** the shared mapper receives an error that is neither an `APIConnectionTimeoutError` nor an `APIError`
- **THEN** it SHALL raise a generic `Error` whose message identifies the surface (e.g. `"Failed to reach upstream /responses endpoint: ..."`)
- **AND** SHALL log it at error severity with the model and stream flag

#### Scenario: Each client's error mapping is byte-identical to its pre-extraction behavior
- **WHEN** the same upstream error is presented to `ChatCompletionsClient`, `ResponsesClient`, and `MessagesClient` before and after the extraction
- **THEN** each client SHALL raise the identical error type, status code, message body, and log line (modulo the per-surface label, which is unchanged) as before the extraction

### Requirement: The three native transports SHALL share request-options resolution and request-id injection
The gateway SHALL provide shared `resolveRequestOptions` and `applyRequestId` helpers in `src/upstream/transport.ts`, and a single `REQUEST_ID_HEADER` constant. Each native transport SHALL delegate to these and SHALL NOT define its own copies.

#### Scenario: Per-call options resolve per-request override over instance default
- **WHEN** a native transport resolves its SDK per-call `RequestOptions`
- **THEN** each field SHALL resolve as per-request override → instance default → SDK default (omitted)
- **AND** the resolution SHALL be identical to the pre-extraction `resolveRequestOptions` behavior

#### Scenario: The request-id header uses one canonical casing
- **WHEN** a native transport injects the gateway request id as a header on the upstream call
- **THEN** all three transports SHALL emit the header using the single `REQUEST_ID_HEADER` constant
- **AND** the constant value SHALL be `X-Request-ID`
- **AND** no transport SHALL emit a divergent casing

#### Scenario: The Responses path normalizes to the majority casing with no behavior change
- **WHEN** the `ResponsesClient` injects the request-id header after the extraction
- **THEN** it SHALL emit `X-Request-ID` (matching `ChatCompletionsClient` and `MessagesClient`), normalizing the pre-extraction lowercase-`d` `X-Request-Id` outlier
- **AND** because HTTP header field names are case-insensitive (RFC 9110 §5.1), this SHALL constitute no observable behavior change for conformant clients, servers, and intermediaries

### Requirement: The SSE streaming response-header block SHALL be a single shared helper
The gateway SHALL provide a `setStreamingHeaders(reply)` helper in `src/shared.ts` that sets the SSE content-type plus the `cache-control`, `connection`, and `x-accel-buffering` headers. All streaming response paths SHALL call `setStreamingHeaders(reply)` and SHALL NOT inline the four-line block.

#### Scenario: All streaming paths use the shared helper
- **WHEN** any streaming response path sets SSE response headers — the copilot-proxy stream branch, the chain stream branch, the direct-model stream branch in `request-pipeline.ts`, or the `onStream406` fallback in `responses.ts`
- **THEN** it SHALL call `setStreamingHeaders(reply)` imported from `src/shared.ts`
- **AND** SHALL NOT inline the `.header("cache-control", ...)` / `.header("connection", ...)` / `.header("x-accel-buffering", ...)` chain

#### Scenario: The shared helper sets the exact same headers
- **WHEN** `setStreamingHeaders(reply)` is called
- **THEN** the reply SHALL carry content-type `text/event-stream; charset=utf-8`, `cache-control: no-cache, no-transform`, `connection: keep-alive`, and `x-accel-buffering: no`, identical to the pre-extraction inline block

### Requirement: The push/flush stream-driver generators SHALL be consolidated behind a single driver
The gateway SHALL provide a single `driveStreamTranslator(source, translator)` push/flush driver in `src/routes/stream-helpers.ts`. The four former near-identical generators (`translateStream`, `translateAnthropicStream`, `translateCopilotResponseStream`, `translateCopilotAnthropicStream`) SHALL be preserved as thin wrappers that construct their translator and source and delegate to `driveStreamTranslator`.

#### Scenario: The shared driver runs the identical push/flush loop
- **WHEN** `driveStreamTranslator` is called with a source async iterable and a translator exposing `push(chunk): string[]` and `flush(): string[]`
- **THEN** for each chunk from the source it SHALL call `translator.push(chunk)` and yield each returned frame, and after the source drains it SHALL call `translator.flush()` and yield each returned frame

#### Scenario: The named wrappers produce identical SSE sequences
- **WHEN** each of the four named wrappers (`translateStream`, `translateAnthropicStream`, `translateCopilotResponseStream`, `translateCopilotAnthropicStream`) is called with the same inputs as before consolidation
- **THEN** it SHALL yield identical SSE event sequences to its pre-consolidation implementation

### Requirement: The two isRecord predicates SHALL be named to reflect their array semantics
The gateway SHALL keep `isRecord` in `src/shared.ts` as the strict predicate that rejects arrays (`typeof value === "object" && value !== null && !Array.isArray(value)`). The Responses unknown-field scan variant in `src/routes/request-pipeline.ts`, which accepts arrays (`typeof value === "object" && value !== null`), SHALL be renamed to `isRecordOrArray` so the divergence is visible at the call site.

#### Scenario: The strict isRecord rejects arrays
- **WHEN** `isRecord` (from `src/shared.ts`) is called with an array
- **THEN** it SHALL return `false`

#### Scenario: The Responses scan variant accepts arrays by design
- **WHEN** `isRecordOrArray` (from `src/routes/request-pipeline.ts`) is called with an array
- **THEN** it SHALL return `true`
- **AND** the call site in `listUnknownResponsesTopLevelFields` SHALL continue to treat an array body as "no unknown top-level fields" (the pre-existing behavior), because `Object.keys` over an array yields index strings that never match `RESPONSES_ALLOWED_TOP_LEVEL_FIELDS`

#### Scenario: The behavior-preservation comment is updated
- **WHEN** the renamed `isRecordOrArray` is inspected
- **THEN** its doc comment SHALL state that accepting arrays is intentional for the Responses unknown-field scan, and SHALL no longer frame the divergence as an open follow-up
