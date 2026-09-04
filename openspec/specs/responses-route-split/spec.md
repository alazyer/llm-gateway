# responses-route-split Specification

## Purpose

Decomposition of the monolithic `src/routes/responses.ts` into focused,
single-responsibility modules behind a `Surface` strategy interface. This is a
structural refactor — the three inference surfaces (Responses, Chat
Completions, Anthropic Messages) share one request pipeline (`request-pipeline.ts`)
rather than near-identical inlined skeletons. This spec describes the module
decomposition as it exists today; it reconciles an earlier version that
mandated module names and symbols which diverged from the actual extracted code.

## Requirements

### Requirement: responses.ts SHALL be a thin route plugin that wires the shared pipeline to per-surface strategies

The `src/routes/responses.ts` module SHALL export `responsesRoutes`, a Fastify
plugin that registers the three inference surfaces and delegates the shared
control flow to `createRequestPipeline` (from `./request-pipeline.ts`). It SHALL
own only route registration, the per-call upstream-transport client cache
(keyed `${baseUrl}::${apiKey}::${upstreamSurface}`), per-call timeout/retry
threading, and the unknown-field counters. It SHALL NOT contain request parsing,
stream translation, error formatting, or copilot-proxy logic directly.

#### Scenario: responses.ts delegates to the pipeline
- **WHEN** `src/routes/responses.ts` is inspected
- **THEN** it SHALL import `createRequestPipeline` and the per-surface strategies, and the route handlers SHALL call the pipeline's `handle` rather than inlining the control flow

#### Scenario: responses.ts re-exports public symbols for backward compatibility
- **WHEN** a consumer imports `RouteError` or `GatewayError` from `../routes/responses.js`
- **THEN** the import SHALL resolve (re-exported from `../errors.js`)
- **AND** `createAnthropicModelsList` and `createModelsList` SHALL be re-exported from `./model-records.js`

### Requirement: The shared request pipeline SHALL live in request-pipeline.ts behind a Surface strategy interface

`src/routes/request-pipeline.ts` SHALL export `createRequestPipeline(ctx)`,
returning a `handle(surface, request, reply)` function that runs the shared
control flow: parse → resolve target (copilot-proxy / chain / direct-model) →
capability gating → translate to canonical Chat-Completions pivot (or pass
through) → invoke the upstream transport → translate response → stream/non-stream
mode with SSE framing → `sendRouteError` catch. It SHALL define the `Surface<P>`
strategy interface (`parse`, `format`, `translatorsFor`), `ParsedRequest`,
`CanonicalTranslators`, `PipelineContext`, and the model-resolution helpers
(`resolveModel`, `ensureModelRuntimeReady`, `getEffectiveRequestedModel`).

#### Scenario: Pipeline runs the shared skeleton for any surface
- **WHEN** `handle(surface, request, reply)` is called for any of the three inference surfaces
- **THEN** the same parse → resolve → gate → translate → invoke → translate → stream/error flow SHALL run, parameterized by the surface strategy

### Requirement: Request parsing SHALL be isolated in request-parsers.ts

`src/routes/request-parsers.ts` SHALL export the three surface parsers
(`parseResponseRequest`, `parseAnthropicMessagesRequest`,
`parseChatCompletionsRequest`) and the validation predicates they depend on
(`hasAnthropicVersionHeader`, `getStatusFilter`, `hasUsableInput`,
`hasUsableInputItemContent`, `hasUsableMessageContent`, `isResponseInput`,
`isResponseInputItem`, `isResponseMessageItem`, `isResponsesTool`,
`isResponseContentPart`, `isResponseRole`, `isResponseInputItem`),
plus `buildTranslationOptions`, `wrapFieldErrors`, and `formatZodError`. It
SHALL export the parsed-request types (`ParsedResponseRequest`,
`ParsedAnthropicMessagesRequest`, `ParsedChatCompletionsRequest`).

#### Scenario: request-parsers exports the three surface parsers
- **WHEN** `src/routes/request-parsers.ts` is inspected
- **THEN** it SHALL export `parseResponseRequest`, `parseAnthropicMessagesRequest`, and `parseChatCompletionsRequest`

### Requirement: Model metadata construction SHALL be isolated in model-records.ts

`src/routes/model-records.ts` SHALL export `createModelsList`,
`createAnthropicModelsList`, and `getAllModelRecords`, plus the
`ModelRecord` and `AnthropicModelRecord` types.

#### Scenario: model-records exports the list functions
- **WHEN** `src/routes/model-records.ts` is inspected
- **THEN** it SHALL export `createModelsList`, `createAnthropicModelsList`, and `getAllModelRecords`

### Requirement: Error handling SHALL be isolated in error-senders.ts

`src/routes/error-senders.ts` SHALL export `sendRouteError` — the single
error-sender that formats an error into the requested `ErrorFormat`
(`"gateway"` | `"anthropic"` | `"openai"`) — and the `ErrorFormat` type. The
`RouteError` and `GatewayError` classes SHALL remain in `src/errors.js` and be
re-exported by `responses.ts` for backward compatibility.

#### Scenario: error-senders exports the unified error sender
- **WHEN** `src/routes/error-senders.ts` is inspected
- **THEN** it SHALL export `sendRouteError` and the `ErrorFormat` type
- **AND** it SHALL import `RouteError` and `UpstreamCircuitOpenError` from `../errors.js`

### Requirement: Stream adaptation SHALL be isolated in stream-helpers.ts

`src/routes/stream-helpers.ts` SHALL export the stream translators
(`translateStream`, `translateAnthropicStream`, `translateCopilotAnthropicStream`,
`translateCopilotResponseStream`, `translateWithStreamTranslator`) and the
stream-utility functions (`createReadableStreamFromAsyncIterable`,
`readableStreamToAsyncIterable`).

#### Scenario: stream-helpers exports the stream translators
- **WHEN** `src/routes/stream-helpers.ts` is inspected
- **THEN** it SHALL export `translateStream`, `translateAnthropicStream`, and `readableStreamToAsyncIterable`

### Requirement: Copilot-proxy integration SHALL be isolated in copilot-proxy-adapter.ts

`src/routes/copilot-proxy-adapter.ts` SHALL export the copilot-proxy model
resolution (`getCopilotProxyModelOrThrow`, `isAllowedCopilotProxyModel`,
`getAllowedCopilotPrefixes`), request dispatch (`dispatchCopilotProxyRequest`,
`collectCopilotCompletion`), usage translation (`translateCopilotUsage`,
`getCopilotErrorStatus`), and stream/chunk construction
(`createCopilotChatCompletionChunk`, `createCopilotChatCompletionStream`).

#### Scenario: copilot-proxy-adapter exports copilot-specific functions
- **WHEN** `src/routes/copilot-proxy-adapter.ts` is inspected
- **THEN** it SHALL export `getCopilotProxyModelOrThrow`, `dispatchCopilotProxyRequest`, `collectCopilotCompletion`, and `translateCopilotUsage`

### Requirement: The extraction SHALL be behavior-preserving

All existing integration and unit tests SHALL pass after the extraction with
only import-path updates. No behavior, API contract, or error response shape
SHALL change as a result of the module split.

#### Scenario: test suite passes after extraction
- **WHEN** `npm test` is run
- **THEN** all tests SHALL pass with the same results as before the extraction
