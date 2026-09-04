# responses-route-split Specification Delta

## Purpose
Reconcile the canonical `responses-route-split` spec to match the actual extracted module decomposition. The prior version mandated symbols that diverged from the code (`createModelRecord`, `sendError`/`sendAnthropicError`/`sendOpenAiError`, `isCopilotModelName`/`resolveCopilotModel`/`mapCopilotUsage`, `readableStreamToAsyncIterable`/`createDisconnectAbortSignal`) and omitted the `request-pipeline.ts` module entirely.

## MODIFIED Requirements

### Requirement: responses.ts SHALL be a thin route registration module

The `src/routes/responses.ts` module SHALL export `responsesRoutes`, a Fastify plugin that registers the three inference surfaces and delegates the shared control flow to `createRequestPipeline` (from `./request-pipeline.ts`). It SHALL own only route registration, the per-call upstream-transport client cache, per-call timeout/retry threading, and the unknown-field counters. It SHALL NOT contain request parsing, stream translation, error formatting, or copilot-proxy logic directly.

#### Scenario: responses.ts imports from extracted modules
- **WHEN** `src/routes/responses.ts` is inspected
- **THEN** it SHALL import `createRequestPipeline` and the per-surface strategies, and the route handlers SHALL call the pipeline's `handle` rather than inlining the control flow

#### Scenario: responses.ts re-exports public symbols
- **WHEN** a consumer imports a symbol (e.g., `RouteError`, `GatewayError`, `createModelsList`, `createAnthropicModelsList`) from `../routes/responses.js`
- **THEN** the import SHALL resolve to the re-exported symbol from `../errors.js` or `./model-records.js`

### Requirement: The shared request pipeline SHALL live in request-pipeline.ts behind a Surface strategy interface

`src/routes/request-pipeline.ts` SHALL export `createRequestPipeline(ctx)`, returning a `handle(surface, request, reply)` function that runs the shared control flow: parse → resolve target (copilot-proxy / chain / direct-model) → capability gating → translate to canonical / pass through → invoke the upstream transport → translate response → stream/non-stream mode → `sendRouteError` catch.

#### Scenario: Pipeline runs the shared skeleton for any surface
- **WHEN** `handle(surface, request, reply)` is called for any of the three inference surfaces
- **THEN** the same parse → resolve → gate → translate → invoke → translate → stream/error flow SHALL run, parameterized by the surface strategy

### Requirement: Request parsing SHALL be isolated in a dedicated module

All request parsing functions and validation predicates SHALL be extracted to `src/routes/request-parsers.ts`.

#### Scenario: request-parsers exports parsing functions
- **WHEN** `src/routes/request-parsers.ts` is inspected
- **THEN** it SHALL export at minimum: `parseResponseRequest`, `parseAnthropicMessagesRequest`, `parseChatCompletionsRequest`, and the validation predicates they depend on

#### Scenario: parsed request output is unchanged
- **WHEN** the extracted parse functions are called with the same inputs
- **THEN** they SHALL return identical results to the original inline functions, including throwing the same errors for invalid input

### Requirement: Model metadata construction SHALL be isolated in a dedicated module

All model record types and their creation/listing functions SHALL be extracted to `src/routes/model-records.ts`.

#### Scenario: model-records exports metadata functions
- **WHEN** `src/routes/model-records.ts` is inspected
- **THEN** it SHALL export at minimum: `createModelsList`, `createAnthropicModelsList`, `getAllModelRecords`, and the `ModelRecord`/`AnthropicModelRecord` types

#### Scenario: model metadata output is unchanged
- **WHEN** the extracted model record functions are called with the same inputs
- **THEN** they SHALL return identical objects to the original inline functions

### Requirement: Error handling SHALL be isolated in a dedicated module

Error formatting SHALL be extracted to `src/routes/error-senders.ts`. The `RouteError` and `GatewayError` classes SHALL remain in `src/errors.js` and be re-exported by `responses.ts` for backward compatibility.

#### Scenario: error-senders exports error types and functions
- **WHEN** `src/routes/error-senders.ts` is inspected
- **THEN** it SHALL export `sendRouteError` and the `ErrorFormat` type, and SHALL import `RouteError`/`UpstreamCircuitOpenError` from `../errors.js`

#### Scenario: error responses are unchanged
- **WHEN** the extracted error function is called with the same error objects
- **THEN** it SHALL produce identical HTTP responses (status code, headers, body) to the original inline functions

### Requirement: Stream adaptation SHALL be isolated in a dedicated module

Stream translation generators and stream utility functions SHALL be extracted to `src/routes/stream-helpers.ts`.

#### Scenario: stream-helpers exports stream utilities
- **WHEN** `src/routes/stream-helpers.ts` is inspected
- **THEN** it SHALL export at minimum: `translateStream`, `translateAnthropicStream`, `createReadableStreamFromAsyncIterable`, `readableStreamToAsyncIterable`

#### Scenario: stream output is unchanged
- **WHEN** the extracted stream functions are called with the same inputs
- **THEN** they SHALL produce identical SSE event sequences to the original inline functions

### Requirement: Copilot-proxy integration SHALL be isolated in a dedicated module

All copilot-proxy model resolution, request dispatch, usage mapping, and stream/chunk construction functions SHALL be extracted to `src/routes/copilot-proxy-adapter.ts`.

#### Scenario: copilot-proxy-adapter exports copilot-specific functions
- **WHEN** `src/routes/copilot-proxy-adapter.ts` is inspected
- **THEN** it SHALL export at minimum: `getCopilotProxyModelOrThrow`, `dispatchCopilotProxyRequest`, `collectCopilotCompletion`, `translateCopilotUsage`

#### Scenario: copilot-proxy functions produce identical behavior
- **WHEN** the extracted copilot-proxy functions are called
- **THEN** they SHALL produce identical results to the original inline functions in `responses.ts`

### Requirement: All existing tests SHALL pass without modification

The extraction SHALL be behavior-preserving. All existing integration and unit tests SHALL pass with only import path updates.

#### Scenario: test suite passes after extraction
- **WHEN** `npm test` is run after the extraction
- **THEN** all tests SHALL pass with the same results as before the extraction
