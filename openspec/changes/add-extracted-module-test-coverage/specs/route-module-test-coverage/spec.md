## Purpose
Define direct unit-test coverage for the six extracted/created modules that currently rely only on indirect `createApp` integration: four route modules extracted from `responses.ts` by the `maintainability-route-split-dedupe` change, the Prometheus metrics collector, and the AI-chat audit repository. Each module's exported functions and types SHALL be exercised by a dedicated vitest unit test file under `tests/`, importing the module directly — no `createApp`. The coverage bar is per exported symbol (≥1 happy-path + ≥1 edge/error case), not a blanket percentage.

## ADDED Requirements

### Requirement: `request-parsers.ts` SHALL be covered by `tests/request-parsers.test.ts`
The test file `tests/request-parsers.test.ts` SHALL import every exported symbol from `../src/routes/request-parsers.js` directly and exercise each with at least one happy-path and one edge/error assertion. The module exports: `hasAnthropicVersionHeader`, `getStatusFilter`, `hasUsableInput`, `hasUsableInputItemContent`, `hasUsableMessageContent`, `buildTranslationOptions`, `wrapFieldErrors`, `parseResponseRequest`, `parseAnthropicMessagesRequest`, `parseChatCompletionsRequest`, `isResponseInput`, `isResponseInputItem`, `isResponseMessageItem`, `isResponsesTool`, `isResponseContentPart`, `isResponseRole`, `formatZodError`, and the types `ParsedResponseRequest`, `ParsedAnthropicMessagesRequest`, `ParsedChatCompletionsRequest`.

#### Scenario: Each parser has a happy-path and an error/edge case
- **WHEN** the test exercises `parseResponseRequest`, `parseAnthropicMessagesRequest`, and `parseChatCompletionsRequest`
- **THEN** each SHALL have ≥1 happy-path case that accepts a well-formed request for its surface and returns the parsed typed object
- **AND** each SHALL have ≥1 error/edge case: a malformed body that yields a structured error (exercising `formatZodError` / `wrapFieldErrors`), or an empty/missing-field input

#### Scenario: Pure predicates get truthy and falsy cases
- **WHEN** the test exercises `hasAnthropicVersionHeader`, `hasUsableInput`, `hasUsableInputItemContent`, `hasUsableMessageContent`, `isResponseInput`, `isResponseInputItem`, `isResponseMessageItem`, `isResponsesTool`, `isResponseContentPart`, `isResponseRole`
- **THEN** each SHALL have ≥1 truthy case (a value matching the predicate) and ≥1 falsy case (a value that does not)

#### Scenario: Helpers are covered
- **WHEN** the test exercises `getStatusFilter`, `buildTranslationOptions`, `wrapFieldErrors`, `formatZodError`
- **THEN** each SHALL have ≥1 happy-path case asserting its returned shape/value
- **AND** `wrapFieldErrors` / `formatZodError` SHALL additionally have ≥1 case asserting the error envelope shape on a zod failure

### Requirement: `model-records.ts` SHALL be covered by `tests/model-records.test.ts`
The test file `tests/model-records.test.ts` SHALL import `createModelsList`, `createAnthropicModelsList`, `getAllModelRecords` from `../src/routes/model-records.js` directly and exercise each with at least one happy-path and one edge assertion. The types `ModelRecord` and `AnthropicModelRecord` are covered transitively by constructing records.

#### Scenario: Model-list builders happy-path
- **WHEN** the test exercises `createModelsList` and `createAnthropicModelsList` with a representative model-config input
- **THEN** each SHALL return the documented record shape (id, object, created, owned_by, etc.) for at least one model

#### Scenario: getAllModelRecords happy-path and edge
- **WHEN** the test exercises `getAllModelRecords`
- **THEN** it SHALL have ≥1 happy-path case (non-empty model set returns the expected records)
- **AND** ≥1 edge case (empty model set, or a model with optional/missing fields) asserting the graceful behavior

#### Scenario: Anthropic variant differs in shape
- **WHEN** `createAnthropicModelsList` is exercised
- **THEN** the test SHALL assert the Anthropic-specific record shape distinct from the OpenAI-style `createModelsList` output

### Requirement: `stream-helpers.ts` SHALL be covered by `tests/stream-helpers.test.ts`
The test file `tests/stream-helpers.test.ts` SHALL import `createReadableStreamFromAsyncIterable`, `readableStreamToAsyncIterable`, `translateAnthropicStream`, `translateCopilotAnthropicStream`, `translateCopilotResponseStream`, `translateStream`, `translateWithStreamTranslator` from `../src/routes/stream-helpers.js` directly and exercise each with at least one happy-path and one edge assertion.

#### Scenario: Stream adapter happy-path
- **WHEN** the test exercises each of `translateAnthropicStream`, `translateCopilotAnthropicStream`, `translateCopilotResponseStream`, `translateStream`, `translateWithStreamTranslator` with a representative upstream message sequence
- **THEN** each SHALL produce ≥1 expected downstream chunk/assertion for the happy path

#### Scenario: Stream adapter edge cases
- **WHEN** the test exercises the stream adapters
- **THEN** each SHALL have ≥1 edge case: an empty input iterable, a single-terminator sequence, or an unexpected/unknown message type asserting the adapter does not throw uncaught and does not silently drop the terminator

#### Scenario: Readable/async-iterable round-trip
- **WHEN** the test exercises `createReadableStreamFromAsyncIterable` and `readableStreamToAsyncIterable`
- **THEN** a round-trip (iterable → readable stream → async iterable) SHALL yield the same chunk sequence as the input
- **AND** an empty iterable SHALL produce an empty stream without error

### Requirement: `copilot-proxy-adapter.ts` SHALL be covered by `tests/copilot-proxy-adapter.test.ts`
The test file `tests/copilot-proxy-adapter.test.ts` SHALL import `translateCopilotUsage`, `getCopilotErrorStatus`, `createCopilotChatCompletionChunk`, `createCopilotChatCompletionStream`, `collectCopilotCompletion`, `dispatchCopilotProxyRequest`, `getAllowedCopilotPrefixes`, `getCopilotProxyModelOrThrow`, `isAllowedCopilotProxyModel` from `../src/routes/copilot-proxy-adapter.js` directly and exercise each with at least one happy-path and one edge/error assertion.

#### Scenario: Usage/error helpers
- **WHEN** the test exercises `translateCopilotUsage` and `getCopilotErrorStatus`
- **THEN** `translateCopilotUsage` SHALL have ≥1 happy-path case (representative copilot usage → chat-completions usage shape) and ≥1 edge case (empty/zero usage)
- **AND** `getCopilotErrorStatus` SHALL have ≥1 case per status-class branch (a message mapping to each distinct HTTP status it can return)

#### Scenario: Chunk/stream creation
- **WHEN** the test exercises `createCopilotChatCompletionChunk` and `createCopilotChatCompletionStream`
- **THEN** each SHALL have ≥1 happy-path case asserting the produced chunk/stream shape
- **AND** `createCopilotChatCompletionStream` SHALL have ≥1 edge case (empty input or single-terminator) asserting no uncaught throw and correct terminal chunk

#### Scenario: Pivot functions
- **WHEN** the test exercises `collectCopilotCompletion`, `dispatchCopilotProxyRequest`
- **THEN** each SHALL have ≥1 happy-path case (mocked copilot response → collected completion / dispatched request) and ≥1 error case (upstream failure or malformed response) asserting the error surfaces, not a silent swallow

#### Scenario: Prefix/model allow-list
- **WHEN** the test exercises `getAllowedCopilotPrefixes`, `getCopilotProxyModelOrThrow`, `isAllowedCopilotProxyModel`
- **THEN** `isAllowedCopilotProxyModel` SHALL have ≥1 truthy case and ≥1 falsy case
- **AND** `getCopilotProxyModelOrThrow` SHALL have ≥1 happy-path case (allowed model resolves) and ≥1 error case (disallowed/unknown model throws)
- **AND** `getAllowedCopilotPrefixes` SHALL have ≥1 case asserting the returned prefix set shape

### Requirement: `metrics/collector.ts` SHALL be covered by `tests/metrics/collector.test.ts`
The test file `tests/metrics/collector.test.ts` SHALL import `statusClassFromCode`, `collectMetrics` (the `GatewayMetrics` singleton) from `../src/metrics/collector.js` directly and exercise the metrics contract. Tests SHALL call `collectMetrics.reset()` in `beforeEach` for value isolation.

#### Scenario: statusClassFromCode covers all coarse buckets
- **WHEN** the test exercises `statusClassFromCode`
- **THEN** it SHALL assert `2xx` for codes 200–299, `4xx` for codes 400–499, and `5xx` for all other codes (including 3xx, 1xx, and out-of-range)

#### Scenario: Singleton registers exactly the five instruments
- **WHEN** the test reads `collectMetrics.registry.getMetricsAsJSON()`
- **THEN** the registry SHALL contain exactly five instruments: `gateway_requests_total` (Counter), `gateway_upstream_latency_ms` (Histogram), `gateway_upstream_errors_total` (Counter), `gateway_rate_limit_hits_total` (Counter), `gateway_in_flight_requests` (Gauge)
- **AND** each instrument SHALL have the documented label names (`requestsTotal`: surface/method/status_class; `upstreamLatencyMs`: surface/model/stream; `upstreamErrorsTotal`: surface/model/status_class/error_kind; `rateLimitHits`: surface; `inFlight`: surface)

#### Scenario: Counter/histogram increment and observe
- **WHEN** the test calls `.inc(...)` on `requestsTotal` / `upstreamErrorsTotal` / `rateLimitHits` and `.observe(...)` / `.inc()` / `.dec()` on `upstreamLatencyMs` / `inFlight`
- **THEN** the registry values SHALL reflect the increments/observations for the given label set
- **AND** a label set not previously used SHALL create a new time series without error

#### Scenario: reset() zeroes values without unregistering
- **WHEN** the test increments a counter, then calls `collectMetrics.reset()`
- **THEN** the counter value SHALL be zeroed
- **AND** the instruments SHALL remain registered (the five instrument names still present in `getMetricsAsJSON()`)

#### Scenario: Histogram buckets
- **WHEN** the test inspects `upstreamLatencyMs`
- **THEN** the histogram SHALL expose the documented bucket boundaries `[5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]`

### Requirement: `ai-chat-audit-repository.ts` SHALL be covered by `tests/db/ai-chat-audit-repository.test.ts`
The test file `tests/db/ai-chat-audit-repository.test.ts` SHALL import `insertAiChatAuditEvent` and `AiChatAuditEventRow` from `../../src/db/ai-chat-audit-repository.js` directly. It SHALL set up a real temp SQLite database (the `tests/db-repository.test.ts` pattern): `openDatabase` on a temp directory, `runMigrations(allMigrations)` to create the `ai_chat_audit_events` table (migration `003`), and `closeDatabase` + `rmSync` in `afterEach`. Because the module exports only insertion (no retrieval function), retrieval SHALL be verified by reading the `ai_chat_audit_events` table back via `getDatabase().prepare("SELECT ... FROM ai_chat_audit_events WHERE ...").all()`.

#### Scenario: Insert persists a full audit row
- **WHEN** the test calls `insertAiChatAuditEvent` with a complete `AiChatAuditEventRow` (all fields populated, `error_class` non-null, `prompt_redacted`/`response_redacted` set)
- **THEN** a `SELECT` by `id` SHALL return a row whose columns equal the input values, including `error_class`, `prompt_redacted`, and `response_redacted`

#### Scenario: Insert with null error_class and redaction flags cleared
- **WHEN** the test calls `insertAiChatAuditEvent` with `error_class: null`, `prompt_redacted: 0`, `response_redacted: 0`
- **THEN** the persisted row SHALL store `error_class` as NULL and the redaction flags as 0

#### Scenario: Multiple inserts for one session are independently retrievable
- **WHEN** the test inserts two rows with the same `session_id` but distinct `id`/`timestamp`
- **THEN** a `SELECT ... WHERE session_id = ? ORDER BY timestamp DESC` SHALL return both rows in descending timestamp order
- **AND** both rows SHALL be independently retrievable by their `id`

#### Scenario: Insert failure on a missing migration
- **WHEN** the database has NOT run migration `003` (table absent) and `insertAiChatAuditEvent` is called
- **THEN** the insert SHALL throw (table does not exist), surfacing the failure rather than silently dropping the audit row

### Requirement: Test files SHALL be unit tests, not integration
All six test files SHALL import their target module directly and SHALL NOT call `createApp`. Where a Fastify request/reply is needed, the test SHALL construct a minimal stub (following `tests/request-translation.test.ts` / `tests/circuit-breaker.test.ts`). The audit-repository test is the only one that boots a database, and it uses a temp file, not the production DB.

#### Scenario: No createApp import in any new test file
- **WHEN** the test suite runs
- **THEN** none of the six new test files SHALL import `createApp` from `../src/app.js` (or equivalent)
- **AND** each SHALL import its target module via the direct `../src/...js` path

### Requirement: Coverage bar SHALL be per exported symbol with happy-path and edge/error
Every exported function in each of the six target modules SHALL have at least one happy-path assertion and at least one edge or error-case assertion in its corresponding test file. Pure predicate (`is*`/`has*`) functions additionally SHALL have both a truthy and a falsy case. Type-only exports are covered transitively by runtime tests that construct them and do not require a standalone test.

#### Scenario: A symbol lacking both happy and edge cases fails the bar
- **WHEN** any exported function in a target module is exercised by fewer than one happy-path and one edge/error case
- **THEN** the test file SHALL be considered incomplete and SHALL be updated before the change can be archived

### Requirement: Bug discovery SHALL be flagged, not fixed in this change
If a test authored under this change reveals a genuine defect in one of the six source modules, the test SHALL be committed as `it.fails` (pinning the current wrong behavior) or `it.todo` (documenting the untested gap), and the defect SHALL be recorded under `## Risks` in `proposal.md` for a separate fix change. No source module SHALL be edited in this change.

#### Scenario: Test reveals a source bug
- **WHEN** a happy-path assertion fails because the module behaves incorrectly
- **THEN** the test SHALL be marked `it.fails` with a comment naming the bug
- **AND** the bug SHALL be added to `proposal.md` `## Risks`
- **AND** the corresponding source module SHALL NOT be modified by this change
