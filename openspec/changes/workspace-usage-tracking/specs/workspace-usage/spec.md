# workspace-usage-tracking Specification

## Purpose

Normative specification for per-workspace token usage and cost tracking across
all inference surfaces. The gateway proxies requests to upstream model providers
that return token usage (`prompt_tokens`/`completion_tokens`/`total_tokens` or
the Anthropic equivalent `input_tokens`/`output_tokens`). This spec mandates
that this usage data SHALL be captured from upstream responses and recorded via
`recordRequestUsage()` so workspace usage summaries reflect real token
consumption, not zeros.

## ADDED Requirements

### Requirement: The `extractUsageFromReply` stub SHALL be removed

The `extractUsageFromReply` function (`src/workspace/usage.ts:106`) returns
`undefined` unconditionally because Fastify's `onResponse` hook cannot access
the serialized reply payload. It SHALL be removed. The `onResponse` hook in
`registerUsageTracking` SHALL NOT attempt to extract token usage from the reply.

#### Scenario: `onResponse` hook records request count with zero tokens
- **WHEN** a successful model request completes and the `onResponse` hook fires
- **THEN** the hook SHALL record a usage entry with `promptTokens: 0`, `completionTokens: 0`, `totalTokens: 0` (request counting only)
- **AND** SHALL NOT attempt to parse the reply payload for usage data

#### Scenario: `extractUsageFromReply` is removed from source
- **WHEN** the codebase is searched for `extractUsageFromReply`
- **THEN** zero matches SHALL be found

### Requirement: A functional `extractUsageFromBody` helper SHALL extract usage from upstream response bodies

A new helper SHALL parse the `usage` object from a Chat Completions upstream
response body. It SHALL read `prompt_tokens`, `completion_tokens`, and
`total_tokens` from the `usage` field of the response. If any field is missing
or not a number, it SHALL default to 0. If the `usage` object is absent
entirely, it SHALL return `undefined`.

#### Scenario: Non-streaming response with full usage object
- **WHEN** the upstream response body contains `{ "usage": { "prompt_tokens": 42, "completion_tokens": 58, "total_tokens": 100 } }`
- **THEN** `extractUsageFromBody(body)` SHALL return `{ promptTokens: 42, completionTokens: 58, totalTokens: 100 }`

#### Scenario: Non-streaming response with partial usage object
- **WHEN** the upstream response body contains `{ "usage": { "prompt_tokens": 42, "completion_tokens": 58 } }` (no `total_tokens`)
- **THEN** `extractUsageFromBody(body)` SHALL return `{ promptTokens: 42, completionTokens: 58, totalTokens: 0 }`

#### Scenario: Non-streaming response with no usage object
- **WHEN** the upstream response body does not contain a `usage` field
- **THEN** `extractUsageFromBody(body)` SHALL return `undefined`

### Requirement: Non-streaming route handlers SHALL call `recordRequestUsage()` with extracted usage

For non-streaming responses on all three inference surfaces
(`/v1/responses`, `/v1/messages`, `/v1/chat/completions`), the route handler
(or the pipeline on its behalf) SHALL call `recordRequestUsage()` after
receiving the upstream response and before or after sending the reply. The call
SHALL pass the workspace ID from `request.workspace.id`, the model name, the
route path, and the extracted usage data.

If `extractUsageFromBody` returns `undefined` (no usage in upstream response),
the handler SHALL call `recordRequestUsage()` with zero tokens so the request
is still counted.

#### Scenario: Non-streaming /v1/chat/completions with workspace context
- **WHEN** a request to `/v1/chat/completions` includes a workspace context (`request.workspace` is set)
- **AND** the upstream response contains `usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }`
- **THEN** `recordRequestUsage()` SHALL be called with `{ promptTokens: 100, completionTokens: 200, totalTokens: 300 }`
- **AND** `estimatedCostUsd` SHALL be computed via `estimateCostUsd(model, 100, 200)`

#### Scenario: Non-streaming /v1/responses with no usage in upstream
- **WHEN** a request to `/v1/responses` includes a workspace context
- **AND** the upstream response does not contain a `usage` object
- **THEN** `recordRequestUsage()` SHALL still be called with `{ promptTokens: 0, completionTokens: 0, totalTokens: 0 }`

#### Scenario: Non-streaming request without workspace context
- **WHEN** a request to `/v1/chat/completions` does not include a workspace context (`request.workspace` is undefined)
- **THEN** `recordRequestUsage()` SHALL NOT be called (no workspace to record against)

### Requirement: Streaming route handlers SHALL extract usage from the final SSE chunk and call `recordRequestUsage()`

For streaming responses on all three inference surfaces, the pipeline SHALL
capture usage data from the stream. The Chat Completions stream format emits a
`usage` object in the final SSE chunk when `stream_options.include_usage` is
set. The Anthropic stream format emits `message_delta` events with
`usage.output_tokens`. The Responses stream format may include usage in the
`response.completed` event.

If usage data is available in the stream, the handler SHALL call
`recordRequestUsage()` with the extracted values. If no usage is available in
the stream (the upstream did not include it), the handler SHALL call
`recordRequestUsage()` with zero tokens (best-effort).

#### Scenario: Streaming /v1/chat/completions with usage in final chunk
- **WHEN** a streaming request to `/v1/chat/completions` includes a workspace context
- **AND** the upstream stream's final chunk contains `usage: { prompt_tokens: 50, completion_tokens: 75, total_tokens: 125 }`
- **THEN** `recordRequestUsage()` SHALL be called with `{ promptTokens: 50, completionTokens: 75, totalTokens: 125 }`

#### Scenario: Streaming /v1/messages with usage in message_delta
- **WHEN** a streaming request to `/v1/messages` includes a workspace context
- **AND** the upstream stream emits a `message_delta` event with `usage: { output_tokens: 75 }`
- **AND** a `message_start` event with `usage: { input_tokens: 50 }` was emitted earlier
- **THEN** `recordRequestUsage()` SHALL be called with `{ promptTokens: 50, completionTokens: 75, totalTokens: 125 }`

#### Scenario: Streaming response with no usage in stream
- **WHEN** a streaming request includes a workspace context
- **AND** the upstream stream does not contain any usage data
- **THEN** `recordRequestUsage()` SHALL be called with `{ promptTokens: 0, completionTokens: 0, totalTokens: 0 }`

### Requirement: AI Chat endpoint SHALL thread already-parsed usage to `recordRequestUsage()`

The AI Chat route handler (`src/routes/ai-chat.ts`) already parses
`prompt_tokens`, `completion_tokens`, and `total_tokens` from the upstream
response at line 1137-1140 (non-streaming) and line 1270-1272 (streaming). It
SHALL call `recordRequestUsage()` with these values when a workspace context is
present.

#### Scenario: AI Chat non-streaming with workspace context
- **WHEN** an AI Chat non-streaming request includes a workspace context
- **AND** the upstream response contains `usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }`
- **THEN** `recordRequestUsage()` SHALL be called with `{ promptTokens: 100, completionTokens: 200, totalTokens: 300 }`

#### Scenario: AI Chat streaming with workspace context
- **WHEN** an AI Chat streaming request includes a workspace context
- **AND** the stream result contains `usage: { inputTokens: 50, outputTokens: 75, totalTokens: 125 }`
- **THEN** `recordRequestUsage()` SHALL be called with `{ promptTokens: 50, completionTokens: 75, totalTokens: 125 }`

### Requirement: Count-tokens endpoint SHALL record usage with estimated input tokens

The `/v1/messages/count_tokens` endpoint (`src/routes/responses.ts:504-525`)
SHALL call `recordRequestUsage()` when a workspace context is present. Since
this endpoint performs local estimation via `estimateAnthropicInputTokens()`
(no upstream call), the estimated input token count SHALL be recorded as
`promptTokens`. `completionTokens` SHALL be 0 and `totalTokens` SHALL equal
`promptTokens` (since no output tokens are generated for a count-tokens
request). This provides meaningful cost-tracking data (input token consumption)
for count-tokens requests, not a zero-value row.

#### Scenario: Count-tokens with workspace context
- **WHEN** a request to `/v1/messages/count_tokens` includes a workspace context
- **AND** `estimateAnthropicInputTokens(normalizedRequest)` returns 42
- **THEN** `recordRequestUsage()` SHALL be called with `{ promptTokens: 42, completionTokens: 0, totalTokens: 42 }`
- **AND** the route path SHALL be `/v1/messages/count_tokens`

### Requirement: Usage recording SHALL be best-effort and SHALL NOT fail the request

All calls to `recordRequestUsage()` SHALL be wrapped in error handling so that
a failure in usage recording (storage exception, serialization error, DB
unavailability) does not propagate to the user's response. The error SHALL be
logged at `warn` level with the request ID and workspace ID for
diagnosability.

#### Scenario: Storage failure during usage recording
- **WHEN** `recordRequestUsage()` calls `storage.recordUsage()` and the storage throws an error
- **THEN** the error SHALL be caught and logged at `warn` level
- **AND** the user's response SHALL be unaffected (already sent or still sent successfully)

#### Scenario: Usage recording does not block response
- **WHEN** a non-streaming response is ready to be sent to the client
- **THEN** usage recording MAY happen before or after `reply.send()` without blocking the response

### Requirement: Usage SHALL include model name, route, prompt tokens, completion tokens, total tokens, and estimated cost

Each `recordRequestUsage()` call SHALL include:
- `workspaceId`: from `request.workspace.id`
- `model`: the model name from the parsed request body (or the resolved model name)
- `route`: the request path (e.g., `/v1/chat/completions`)
- `promptTokens`: extracted from upstream response (or 0)
- `completionTokens`: extracted from upstream response (or 0)
- `totalTokens`: extracted from upstream response (or `promptTokens + completionTokens` if not provided)
- `estimatedCostUsd`: computed via `estimateCostUsd(model, promptTokens, completionTokens)`

The `recordRequestUsage()` function signature (`src/workspace/usage.ts:123`)
already accepts these fields and computes `estimatedCostUsd` internally. It
SHALL remain unchanged.

#### Scenario: Usage record contains all required fields
- **WHEN** `recordRequestUsage()` is called with `{ workspaceId, model, route, promptTokens: 100, completionTokens: 200, totalTokens: 300 }`
- **THEN** `storage.recordUsage()` SHALL receive a record with `workspaceId`, `model`, `route`, `promptTokens: 100`, `completionTokens: 200`, `totalTokens: 300`, and `estimatedCostUsd` computed from the pricing table
- **AND** a `timestamp` SHALL be added by `recordUsage()`

### Requirement: The `onResponse` hook SHALL be retained as a fallback counter with dedup

The `registerUsageTracking` `onResponse` hook (`src/workspace/usage.ts:45`)
SHALL continue to fire for every successful model route request. It SHALL
record a usage entry with zero tokens (request counting only) ONLY when the
route handler has NOT already recorded usage for this request.

A `request.usageRecorded` boolean flag SHALL be set by the route handler (or
pipeline on its behalf) after successfully calling `recordRequestUsage()`. The
`onResponse` hook SHALL check this flag and skip recording if it is `true`.
If the flag is not set (route handler failed, workspace not set, storage
absent, exception caught), the `onResponse` hook SHALL fire and record a
zero-token entry so the request is still counted.

This ensures `getUsageSummary().totalRequests`, `getUsageByModel().requests`,
and `getDailyUsage().requests` are not double-counted. The hook is a safety
net, not a duplicate recorder.

The `usageRecorded` flag SHALL be declared in the Fastify module augmentation
in `src/workspace/context.ts` alongside the existing `workspace` and
`workspaceModelConfig` declarations.

#### Scenario: Route handler records usage, onResponse hook skips
- **WHEN** a non-streaming /v1/chat/completions request with workspace context succeeds
- **THEN** the route handler SHALL call `recordRequestUsage()` with real token data and set `request.usageRecorded = true`
- **AND** the `onResponse` hook SHALL check `request.usageRecorded`, find it `true`, and skip recording
- **AND** `getUsageSummary().totalRequests` SHALL reflect exactly 1 request, not 2

#### Scenario: Route handler fails to record, onResponse hook fires as fallback
- **WHEN** a model route request succeeds but the route handler did not call `recordRequestUsage()` (e.g., an exception was caught, workspace was not set, or a code path is not yet wired)
- **THEN** `request.usageRecorded` SHALL NOT be set
- **AND** the `onResponse` hook SHALL fire and record a usage entry with zero tokens
- **AND** the request SHALL be counted in `getUsageSummary().totalRequests`
