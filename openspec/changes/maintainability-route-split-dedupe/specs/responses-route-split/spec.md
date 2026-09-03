## Purpose
Complete the `responses-route-split` capability: finish the four modules mandated by the original decomposition that were never extracted (`request-parsers.ts`, `model-records.ts`, `stream-helpers.ts`, `copilot-proxy-adapter.ts`), and reconcile the spec's symbol lists with the code as it actually stands (the `error-senders.ts` unified `sendRouteError` design; copilot-proxy functions sourced from `copilot-proxy-adapter.ts`). Pure structural extraction — no behavior, API, or logic changes.

## MODIFIED Requirements

### Requirement: responses.ts SHALL be a thin route registration module
The `src/routes/responses.ts` file SHALL contain only the Fastify plugin registration, route handler definitions, the surface strategy wiring, the `getClient` cache, `withPerCallSettings`, and `ResponsesRoutesOptions`. It SHALL NOT contain request parsing, model metadata construction, stream adaptation, or copilot-proxy logic directly — those SHALL be imported from the extracted modules.

#### Scenario: responses.ts imports from extracted modules
- **WHEN** `src/routes/responses.ts` is inspected
- **THEN** it SHALL import request parsers from `./request-parsers.js`, model record functions from `./model-records.js`, stream helpers from `./stream-helpers.js`, and the route plugin SHALL remain the only top-level export of the route surface

#### Scenario: responses.ts re-exports public symbols
- **WHEN** a consumer imports a symbol previously defined in `responses.ts` (e.g. `createModelsList`, `createAnthropicModelsList`) from `../routes/responses.js`
- **THEN** the import SHALL resolve, either because the symbol is now defined in an extracted module and re-exported by `responses.ts`, or because the consumer was updated to import from the canonical new module path

### Requirement: Request parsing SHALL be isolated in a dedicated module
All request parsing functions, zod schemas, parsed-request type aliases, and validation predicates/type guards SHALL be extracted to `src/routes/request-parsers.ts`.

#### Scenario: request-parsers exports parsing functions
- **WHEN** `src/routes/request-parsers.ts` is inspected
- **THEN** it SHALL export at minimum: `parseResponseRequest`, `parseAnthropicMessagesRequest`, `parseChatCompletionsRequest`, `wrapFieldErrors`, `buildTranslationOptions`, and the validation predicates/type guards they depend on (`hasUsableInput`, `hasUsableInputItemContent`, `hasUsableMessageContent`, `hasAnthropicVersionHeader`, `getStatusFilter`, `formatZodError`, `isResponseInput`, `isResponseInputItem`, `isResponseMessageItem`, `isResponsesTool`, `isResponseContentPart`, `isResponseRole`)

#### Scenario: parsed request output is unchanged
- **WHEN** the extracted parse functions are called with the same inputs
- **THEN** they SHALL return identical results to the original inline functions in `responses.ts`, including throwing the same errors for invalid input

### Requirement: Model metadata construction SHALL be isolated in a dedicated module
All model record types (`ModelRecord`, `AnthropicModelRecord`) and their creation/listing functions SHALL be extracted to `src/routes/model-records.ts`.

#### Scenario: model-records exports metadata functions
- **WHEN** `src/routes/model-records.ts` is inspected
- **THEN** it SHALL export at minimum: `ModelRecord`, `AnthropicModelRecord`, `createModelRecord`, `createCopilotModelRecord`, `createChainModelRecord`, `createModelsList`, `createAnthropicModelRecord`, `createAnthropicCopilotModelRecord`, `createAnthropicChainModelRecord`, `createAnthropicModelsList`, `getAllModelRecords`, `filterModelRecords`, `intersectChainModalities`

#### Scenario: model metadata output is unchanged
- **WHEN** the extracted model record functions are called with the same inputs
- **THEN** they SHALL return identical objects to the original inline functions

### Requirement: Stream adaptation SHALL be isolated in a dedicated module
Stream translation generators and the generic stream utility adapters SHALL be extracted to `src/routes/stream-helpers.ts`.

#### Scenario: stream-helpers exports stream utilities
- **WHEN** `src/routes/stream-helpers.ts` is inspected
- **THEN** it SHALL export at minimum: `translateStream`, `translateAnthropicStream`, `translateCopilotResponseStream`, `translateCopilotAnthropicStream`, `translateWithStreamTranslator`, `createReadableStreamFromAsyncIterable`, `readableStreamToAsyncIterable`

#### Scenario: stream output is unchanged
- **WHEN** the extracted stream functions are called with the same inputs
- **THEN** they SHALL produce identical SSE event sequences to the original inline functions

### Requirement: Copilot-proxy integration SHALL be isolated in a dedicated module
All copilot-proxy model resolution, usage mapping, request construction, stream collection, and stream generation functions SHALL be extracted to `src/routes/copilot-proxy-adapter.ts`. `src/routes/request-pipeline.ts` SHALL import these from the adapter and SHALL NOT define its own copies.

#### Scenario: copilot-proxy-adapter exports copilot-specific functions
- **WHEN** `src/routes/copilot-proxy-adapter.ts` is inspected
- **THEN** it SHALL export at minimum: `getAllowedCopilotPrefixes`, `isAllowedCopilotProxyModel`, `getCopilotProxyModelOrThrow`, `buildCopilotProxyRequest`, `dispatchCopilotProxyRequest`, `translateCopilotUsage`, `getCopilotErrorStatus`, `collectCopilotCompletion`, `createCopilotChatCompletionChunk`, `createCopilotChatCompletionStream`, `normalizeCopilotMaxTokens`

#### Scenario: copilot-proxy functions produce identical behavior
- **WHEN** the extracted copilot-proxy functions are called
- **THEN** they SHALL produce identical results to the original inline functions in `request-pipeline.ts`

### Requirement: Error handling SHALL be isolated in a dedicated module with the unified sender design
The `RouteError` class and the unified `sendRouteError` function SHALL be exported from `src/routes/error-senders.ts`. The error sender uses a single `sendRouteError` that classifies the error once and delegates body construction to a pure format builder chosen by the `format` strategy (`"gateway" | "anthropic" | "openai"`) — replacing the three former per-surface `sendError`/`sendAnthropicError`/`sendOpenAiError` functions, which are no longer separate exports.

#### Scenario: error-senders exports error types and functions
- **WHEN** `src/routes/error-senders.ts` is inspected
- **THEN** it SHALL export `sendRouteError` and the `ErrorFormat` type, and SHALL re-export `RouteError`
- **AND** it SHALL NOT export separate `sendError`, `sendAnthropicError`, or `sendOpenAiError` functions

#### Scenario: error responses are unchanged
- **WHEN** `sendRouteError` is called with the same error objects and format strategy
- **THEN** it SHALL produce identical HTTP responses (status code, content-type, JSON body) to the original per-surface senders for each format × error category

### Requirement: All existing tests SHALL pass without modification
The extraction SHALL be behavior-preserving. All existing integration and unit tests SHALL pass with only import path updates.

#### Scenario: test suite passes after extraction
- **WHEN** the test suite is run after the extraction
- **THEN** all tests SHALL pass with the same results as before the extraction, including the translation-fidelity and upstream-surface scenarios that pin the behavior of `responses.ts` and the upstream clients
