# Tasks: Add direct unit-test coverage for extracted route modules and metrics/audit repositories

Test-only change. Six new vitest unit-test files, one per target module. No production source edited.

## 1. `tests/request-parsers.test.ts`

- [x] 1.1 Create `tests/request-parsers.test.ts` importing every exported symbol from `../src/routes/request-parsers.js`.
- [x] 1.2 `parseResponseRequest`, `parseAnthropicMessagesRequest`, `parseChatCompletionsRequest`: ≥1 happy-path (well-formed request → parsed typed object) + ≥1 error/edge (malformed body → structured error via `formatZodError`/`wrapFieldErrors`, or empty/missing field).
- [x] 1.3 Predicates `hasAnthropicVersionHeader`, `hasUsableInput`, `hasUsableInputItemContent`, `hasUsableMessageContent`, `isResponseInput`, `isResponseInputItem`, `isResponseMessageItem`, `isResponsesTool`, `isResponseContentPart`, `isResponseRole`: ≥1 truthy + ≥1 falsy case each.
- [x] 1.4 Helpers `getStatusFilter`, `buildTranslationOptions`, `wrapFieldErrors`, `formatZodError`: ≥1 happy-path; `wrapFieldErrors`/`formatZodError` additionally ≥1 zod-error envelope shape assertion.
- [x] 1.5 Run `pnpm test -- request-parsers` green (or `it.fails`/`it.todo` for any revealed bug, flagged in proposal `## Risks`).

## 2. `tests/model-records.test.ts`

- [x] 2.1 Create `tests/model-records.test.ts` importing `createModelsList`, `createAnthropicModelsList`, `getAllModelRecords` from `../src/routes/model-records.js`.
- [x] 2.2 `createModelsList` + `createAnthropicModelsList`: ≥1 happy-path asserting the record shape; assert the Anthropic variant's distinct shape.
- [x] 2.3 `getAllModelRecords`: ≥1 happy-path (non-empty set) + ≥1 edge (empty set or missing optional fields) asserting graceful behavior.
- [x] 2.4 Run `pnpm test -- model-records` green.

## 3. `tests/stream-helpers.test.ts`

- [x] 3.1 Create `tests/stream-helpers.test.ts` importing `createReadableStreamFromAsyncIterable`, `readableStreamToAsyncIterable`, `translateAnthropicStream`, `translateCopilotAnthropicStream`, `translateCopilotResponseStream`, `translateStream`, `translateWithStreamTranslator` from `../src/routes/stream-helpers.js`.
- [x] 3.2 Each of the five `translate*` adapters: ≥1 happy-path (representative message sequence → expected downstream chunk) + ≥1 edge (empty iterable, single-terminator, or unknown message type — assert no uncaught throw and terminator not silently dropped).
- [x] 3.3 `createReadableStreamFromAsyncIterable` + `readableStreamToAsyncIterable`: round-trip preserves chunk sequence; empty iterable → empty stream without error.
- [x] 3.4 Run `pnpm test -- stream-helpers` green.

## 4. `tests/copilot-proxy-adapter.test.ts`

- [x] 4.1 Create `tests/copilot-proxy-adapter.test.ts` importing `translateCopilotUsage`, `getCopilotErrorStatus`, `createCopilotChatCompletionChunk`, `createCopilotChatCompletionStream`, `collectCopilotCompletion`, `dispatchCopilotProxyRequest`, `getAllowedCopilotPrefixes`, `getCopilotProxyModelOrThrow`, `isAllowedCopilotProxyModel` from `../src/routes/copilot-proxy-adapter.js`.
- [x] 4.2 `translateCopilotUsage`: ≥1 happy-path + ≥1 edge (empty/zero usage). `getCopilotErrorStatus`: ≥1 case per status-class branch.
- [x] 4.3 `createCopilotChatCompletionChunk` + `createCopilotChatCompletionStream`: ≥1 happy-path shape assertion; stream additionally ≥1 edge (empty/single-terminator, no uncaught throw, correct terminal chunk).
- [x] 4.4 `collectCopilotCompletion` + `dispatchCopilotProxyRequest`: ≥1 happy-path (mocked copilot response) + ≥1 error case (upstream failure / malformed response — assert error surfaces, no silent swallow).
- [x] 4.5 `isAllowedCopilotProxyModel` truthy+falsy; `getCopilotProxyModelOrThrow` happy-path + throws-on-disallowed; `getAllowedCopilotPrefixes` shape assertion.
- [x] 4.6 Run `pnpm test -- copilot-proxy-adapter` green.

## 5. `tests/metrics/collector.test.ts`

- [x] 5.1 Create `tests/metrics/collector.test.ts` importing `statusClassFromCode`, `collectMetrics` from `../src/metrics/collector.js`. `beforeEach`: `collectMetrics.reset()`.
- [x] 5.2 `statusClassFromCode`: 200–299 → `2xx`, 400–499 → `4xx`, all others (incl. 3xx, 1xx, out-of-range) → `5xx`.
- [x] 5.3 Singleton registers exactly five instruments (`gateway_requests_total`, `gateway_upstream_latency_ms`, `gateway_upstream_errors_total`, `gateway_rate_limit_hits_total`, `gateway_in_flight_requests`) with the documented label names; assert via `registry.getMetricsAsJSON()`.
- [x] 5.4 Counter `.inc(...)`, histogram `.observe(...)`, gauge `.inc()/.dec()`: registry reflects increments/observations for given label set; unseen label set creates a new time series without error.
- [x] 5.5 `reset()` zeroes values, instruments remain registered.
- [x] 5.6 Histogram `upstreamLatencyMs` exposes buckets `[5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]`.
- [x] 5.7 Run `pnpm test -- metrics/collector` green.

## 6. `tests/db/ai-chat-audit-repository.test.ts`

- [x] 6.1 Create `tests/db/ai-chat-audit-repository.test.ts` importing `insertAiChatAuditEvent`, `AiChatAuditEventRow` from `../../src/db/ai-chat-audit-repository.js`. Setup: temp dir, `openDatabase`, `runMigrations(allMigrations)`; `afterEach`: `closeDatabase` + `rmSync`.
- [x] 6.2 Insert a complete `AiChatAuditEventRow` (all fields, `error_class` non-null, redaction flags set); `SELECT` by `id` returns equal columns.
- [x] 6.3 Insert with `error_class: null`, `prompt_redacted: 0`, `response_redacted: 0`; persisted row stores NULL and 0.
- [x] 6.4 Insert two rows same `session_id`, distinct `id`/`timestamp`; `SELECT ... WHERE session_id = ? ORDER BY timestamp DESC` returns both in descending timestamp order; both independently retrievable by `id`.
- [x] 6.5 Without migration `003` (table absent), `insertAiChatAuditEvent` throws (no silent drop).
- [x] 6.6 Run `pnpm test -- db/ai-chat-audit-repository` green.

## 7. Whole-suite gate

- [x] 7.1 `pnpm test` (or `vitest run`) passes across the full suite; no production source module modified by this change.
- [x] 7.2 Any revealed source bug committed as `it.fails`/`it.todo` and recorded in `proposal.md` `## Risks`; no source fix in this change.
