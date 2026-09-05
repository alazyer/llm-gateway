# Implementation Plan: Direct unit-test coverage for extracted route modules + metrics/audit repos

Stage 2 plan for improvement #3 of [COM-546](mention://issue/01a06e9e-8e94-7a37-8517-902414f13ae2). Test-only change: six new vitest unit-test files, one per target module. No production source edited.

- Base: `develop @ c0f7d83b` (confirmed present; all six target modules + reference test conventions exist).
- Branch: `agent/architect/com550-module-test-coverage` (existing Stage-1 branch; commit here, **no remote push**).
- Coverage bar (Decision D4): every exported symbol gets ≥1 happy-path + ≥1 edge/error case. Type-only exports covered transitively. Pure predicates get truthy + falsy.
- Bug discovery → `it.fails`/`it.todo` + flag in `proposal.md` `## Risks`; no source fix in this stage (Decision D7).
- Import convention: `import ... from "../src/routes/<module>.js"` (`.js` extension, ESM). Tests live in `tests/`.

## Shared stub patterns (apply across files)

- **Minimal Fastify request/reply stubs** (request-parsers, copilot-proxy-adapter where a `FastifyRequest` is needed): a plain object `{ headers: {...}, query: {...} }` cast to `Pick<FastifyRequest, "headers" | "query">`. No `createApp` boot. Convention source: `tests/request-translation.test.ts`, `tests/circuit-breaker.test.ts`.
- **`PipelineContext` stub** (copilot-proxy-adapter): a minimal object satisfying the structural fields the adapter reads — `{ config, copilotProxyRegistry?, allowedPrefixes? }`. The adapter imports `getEffectiveRequestedModel` from `request-pipeline.js` (one-way, cycle resolves at call time); stub `ctx.config` with a `GatewayModelConfig`/`AppConfig` subset sufficient for `getEffectiveRequestedModel` to return the requested model.
- **`prom-client` Registry directly** (metrics/collector): do NOT construct a second `GatewayMetrics`. Use the module singleton `collectMetrics` and `collectMetrics.registry.getMetricsAsJSON()` / `.getSingleMetric(...)`. Isolate values via `collectMetrics.reset()` in `beforeEach` (Decision D5).
- **Temp SQLite DB + migrations** (ai-chat-audit-repository): `beforeEach` — `closeDatabase()`, make temp dir, `openDatabase({ GATEWAY_DB_PATH })`, `runMigrations(db, allMigrations)`; `afterEach` — `closeDatabase()` + `rmSync(tempDir, { recursive: true, force: true })`. Read rows back via `getDatabase().prepare("SELECT ...").all()` (Decision D6 — no retrieval function exists). Convention source: `tests/db-repository.test.ts`.

## Step 1 — `tests/request-parsers.test.ts` (new_file, coder)

Imports all 16 exported functions from `../src/routes/request-parsers.js` (+ the 3 type-only exports covered transitively). Convention source: `tests/request-translation.test.ts`.

Coverage:
- `parseResponseRequest`: happy-path (well-formed body `{ model, input, instructions }` → typed parsed object preserving fields); error/edge — missing usable input AND instructions → throws `RouteError` 400; malformed `input` (non-string/non-message-object) → throws 400 via `formatZodError`; `tools` filter keeps only function-type tools (non-function tool types dropped); `tool_choice` accepts `"auto"/"none"/"required"` and `{type:"function",name}` and rejects others.
- `parseAnthropicMessagesRequest`: happy-path (object body with model → normalized); edge — non-object body → throws 400 "must be an object"; non-string `model` → throws 400.
- `parseChatCompletionsRequest`: happy-path (object with non-empty `messages` + model); edge — empty/missing `messages` → throws 400; non-string `model` → throws 400; non-boolean `stream` → throws 400; non-array `tools` → throws 400.
- Predicates (`isResponseInput`, `isResponseInputItem`, `isResponseMessageItem`, `isResponsesTool`, `isResponseContentPart`, `isResponseRole`): truthy + falsy case each. Cover `isResponseInputItem` branches: `function_call`, `function_call_output`, `message`. Cover `isResponseContentPart` branches: `input_text`/`output_text` (needs `.text`), `input_image` (string `image_url`, object `image_url` with valid/invalid `detail`, missing url).
- `hasAnthropicVersionHeader`: truthy (header set) + falsy (absent / empty / whitespace).
- `hasUsableInput` / `hasUsableInputItemContent` / `hasUsableMessageContent`: truthy (string input, function_call item, input_image part) + falsy (whitespace-only string, empty content array).
- `getStatusFilter`: happy-path (query `status` present → returns normalized string) + edge (no query / non-string status → `undefined`).
- `buildTranslationOptions`: happy-path (request with `temperature`/`top_p`/`tool_choice` → options carries them under `model` + optional `log`).
- `wrapFieldErrors`: happy-path (builder returns value → returned unchanged); error-shape — builder throws `TranslatorFieldError` → throws `RouteError` 400 with `details.field` set; non-`TranslatorFieldError` thrown → propagates unchanged.
- `formatZodError`: happy-path (zod error → string prefixed `Invalid /responses request body:` with path:message); shape assertion.

## Step 2 — `tests/model-records.test.ts` (new_file, coder)

Imports `createModelsList`, `createAnthropicModelsList`, `getAllModelRecords` from `../src/routes/model-records.js`. Convention source: `tests/request-translation.test.ts`.

Coverage:
- `createModelsList`: happy-path — minimal `ModelRecordsOptions` (`{ config: { models: [model], modelChains: [] }, copilotProxyRegistry: undefined }`) → `{ object: "list", data: [...] }` with one static `ModelRecord` asserting the full shape (`id`, `object:"model"`, `capabilities.*`, `personality:"default"`, `base_instructions`, `source:"static"`, `status` default `"active"`). Edge — `status` filter argument returns only matching records; absent filter returns all.
- `createAnthropicModelsList`: happy-path — distinct Anthropic shape (`type:"model"`, `created_at` ISO string, no `capabilities`/`object`); assert it differs from the OpenAI record. Edge — status filter behavior.
- `getAllModelRecords`: happy-path (non-empty: static + chain + copilot records merged); edge — empty config (`models: []`, `modelChains: []`, no registry) → `[]`; copilot registry `undefined` → no throw, empty copilot contribution; chain with intersected modalities (members disagree → only `text` survives; `intersectChainModalities` is exercised via `createChainModelRecord`).
- Assert `copilotProxyRegistry.listModels()` contribution: stub a registry returning one `RegisteredCopilotProxyModel` → one `source:"copilot-proxy"` record with `owned_by:"github-copilot"`.

## Step 3 — `tests/stream-helpers.test.ts` (new_file, coder)

Imports `createReadableStreamFromAsyncIterable`, `readableStreamToAsyncIterable`, `translateAnthropicStream`, `translateCopilotAnthropicStream`, `translateCopilotResponseStream`, `translateStream`, `translateWithStreamTranslator` from `../src/routes/stream-helpers.js`. Convention source: `tests/anthropic-request-translation.test.ts`.

Coverage:
- `createReadableStreamFromAsyncIterable` + `readableStreamToAsyncIterable`: round-trip preserves chunk sequence (UTF-8 encode/decode); empty async iterable → empty stream, no throw, closes cleanly.
- `translateStream` + `translateAnthropicStream`: happy-path — feed an upstream `ReadableStream<Uint8Array>` of representative Chat-Completions SSE chunks (via `new Response(...).body` or `new ReadableStream`) → collect yielded frames, assert downstream chunk shape for the target surface; edge — empty source → no frames, no throw, terminator not dropped.
- `translateCopilotResponseStream` + `translateCopilotAnthropicStream`: happy-path — stub a `CopilotProxyRequestHandle` whose `events` async iterable yields `stream_delta`/`stream_done` messages → collected frames match the expected Chat-Completions / Anthropic SSE shape; edge — single `stream_done` only (no deltas) → terminal chunk present, no throw.
- `translateWithStreamTranslator`: happy-path — drive a hand-rolled `{ push, flush }` translator stub over a `ReadableStream<Uint8Array>` → yields `push` frames then `flush` frames in order; edge — unknown/empty source → no uncaught throw.
- Edge shared across all five `translate*`: empty iterable / single-terminator → assert no uncaught throw and the terminator frame is present (not silently dropped).

Note: the `translate*Copilot*` and `translateStream`/`translateAnthropicStream` depend on real translator factories (`createChatCompletionStreamTranslator`, `createAnthropicMessageStreamTranslator`) and `createCopilotChatCompletionStream` (→ `copilot-proxy-adapter.js`). These are production imports exercised directly — acceptable, they are stable landed modules. A `CopilotProxyRequestHandle` stub is a plain `{ events: asyncIterable }`.

## Step 4 — `tests/copilot-proxy-adapter.test.ts` (new_file, coder)

Imports `translateCopilotUsage`, `getCopilotErrorStatus`, `createCopilotChatCompletionChunk`, `createCopilotChatCompletionStream`, `collectCopilotCompletion`, `dispatchCopilotProxyRequest`, `getAllowedCopilotPrefixes`, `getCopilotProxyModelOrThrow`, `isAllowedCopilotProxyModel` from `../src/routes/copilot-proxy-adapter.js`. Convention source: `tests/circuit-breaker.test.ts`.

Coverage:
- `translateCopilotUsage`: happy-path (usage with input/output/total → `{prompt_tokens, completion_tokens, total_tokens}`); edge — `undefined` usage → `undefined`; usage with `total_tokens` undefined → falls back to `input+output`; zero usage → zeros.
- `getCopilotErrorStatus`: one case per branch — `stream_error` with `error.status` set → returns that status; `stream_error` without status / other message types → `502`.
- `createCopilotChatCompletionChunk`: happy-path — `stream_delta` text → chunk with `delta.content`; `stream_delta` tool_call → `delta.tool_calls`; `stream_done` → `finish_reason:"stop"` + usage; edge — unknown `content_type` → empty `delta`, `finish_reason:null`, no throw.
- `createCopilotChatCompletionStream`: happy-path — stub handle yielding text deltas + `stream_done` → collected `data:` frames end with `data: [DONE]\n\n`; edge — `stream_done`-only → terminal + `[DONE]`; `usage`/`progress` deltas skipped (no chunk emitted); error — handle yields `stream_error` → `createCopilotChatCompletionChunk` throws `RouteError` (propagates).
- `collectCopilotCompletion`: happy-path — stub handle yielding text deltas + `stream_done` (with usage) → assembled `ChatCompletionResponse` (`content` concatenated, `finish_reason:"stop"`, `usage` present); tool-call deltas → `finish_reason:"tool_calls"`, tool_calls sorted by index; error — `stream_error` → throws `RouteError` with `getCopilotErrorStatus`; handle closes without `stream_done` → throws `RouteError` 502 "closed without a response".
- `dispatchCopilotProxyRequest`: happy-path — stub `ctx.copilotProxyRegistry.dispatchRequest` returns a handle → returns it; error — registry absent / `dispatchRequest` returns undefined → throws `RouteError` 503.
- `isAllowedCopilotProxyModel`: truthy (model name starts with an allowed prefix) + falsy (no prefix match). `getCopilotProxyModelOrThrow`: happy-path (allowed + registered → model); throws-on-disallowed-or-unregistered-effective-model returns `undefined` OR throws 503 when allowed but `findModel` misses (cover both: disallowed → `undefined`; allowed-but-missing → throws 503). `getAllowedCopilotPrefixes`: shape assertion — `ctx.allowedPrefixes` wins, else `config.copilotProxy?.allowedPrefixes`, else `["copilot-"]`.

`PipelineContext` stub: `{ config: AppConfigSubset, copilotProxyRegistry: stubRegistry, allowedPrefixes?: string[] }`. `getEffectiveRequestedModel(ctx.config, requestedModel)` is a real production call — stub `ctx.config` so it returns `requestedModel` (e.g. `defaultModel` absent, `requestedModel` passed through).

## Step 5 — `tests/metrics/collector.test.ts` (new_file, coder)

Imports `statusClassFromCode`, `collectMetrics` from `../src/metrics/collector.js`. `beforeEach`: `collectMetrics.reset()`. Convention source: `tests/circuit-breaker.test.ts` (unit + `beforeEach` reset). Lives in `tests/metrics/`.

Coverage:
- `statusClassFromCode`: 200/201/299 → `"2xx"`; 400/404/499 → `"4xx"`; 100/300/500/503/0/999 → `"5xx"`.
- Singleton registers exactly five instruments via `collectMetrics.registry.getMetricsAsJSON()`: `gateway_requests_total` (labels `surface,method,status_class`), `gateway_upstream_latency_ms` (labels `surface,model,stream`), `gateway_upstream_errors_total` (labels `surface,model,status_class,error_kind`), `gateway_rate_limit_hits_total` (labels `surface`), `gateway_in_flight_requests` (labels `surface`). Assert names + labelNames arrays.
- `requestsTotal.inc({surface,method,status_class})` → registry reflects the increment for that label set; an unseen label set creates a new time series without error.
- `upstreamLatencyMs.observe({surface,model,stream}, ms)` → registered; assert buckets `[5,10,25,50,100,250,500,1000,2500,5000,10000]` via `collectMetrics.registry.getSingleMetric("gateway_upstream_latency_ms").bucketValues` (or `getMetricsAsJSON()` bucket array).
- `upstreamErrorsTotal.inc(...)`, `rateLimitHits.inc({surface})`, `inFlight.inc()/.dec()` → registry reflects each.
- `reset()` → zeroes counter/gauge values; instruments remain registered (same five names present after reset). Assert a previously-incremented counter reads 0 after reset.

Do NOT construct a second `GatewayMetrics` (Decision D5 — the singleton is the production contract).

## Step 6 — `tests/db/ai-chat-audit-repository.test.ts` (new_file, coder)

Imports `insertAiChatAuditEvent`, `AiChatAuditEventRow` from `../../src/db/ai-chat-audit-repository.js`. Setup: temp dir + `openDatabase` + `runMigrations(allMigrations)`; `afterEach` `closeDatabase` + `rmSync`. Lives in `tests/db/`. Convention source: `tests/db-repository.test.ts`.

Coverage:
- Insert a complete `AiChatAuditEventRow` (all fields, `error_class` non-null, `prompt_redacted:1`, `response_redacted:1`) → `SELECT * FROM ai_chat_audit_events WHERE id = ?` returns a row with equal columns (column order + parameter binding correct).
- Insert with `error_class: null`, `prompt_redacted: 0`, `response_redacted: 0` → persisted row stores `NULL` and `0` (not coerced).
- Insert two rows same `session_id`, distinct `id`/`timestamp` → `SELECT ... WHERE session_id = ? ORDER BY timestamp DESC` returns both in descending timestamp order; both independently retrievable by `id`.
- Without migration `003` (skip `runMigrations` / use a fresh DB without the table) → `insertAiChatAuditEvent` throws (no such table) — no silent drop. Use a separate `beforeEach`-lite setup or a dedicated `describe` with a non-migrated DB.

Read-back via `getDatabase().prepare("SELECT ...").all()` — there is no retrieval function (Decision D6).

## Step 7 — Whole-suite gate (modify: none; verification only)

- `pnpm test` (or `vitest run`) passes across the full suite with the six new files included.
- Confirm `git diff --stat` shows ONLY the six new test files (+ this `impl-plan.md`) — no production source module modified by this change.
- Any revealed source bug committed as `it.fails`/`it.todo` and recorded in `proposal.md` `## Risks`; no source fix in this change (Decision D7).

## Files in scope

- `tests/request-parsers.test.ts` (new)
- `tests/model-records.test.ts` (new)
- `tests/stream-helpers.test.ts` (new)
- `tests/copilot-proxy-adapter.test.ts` (new)
- `tests/metrics/collector.test.ts` (new)
- `tests/db/ai-chat-audit-repository.test.ts` (new)
- `openspec/changes/add-extracted-module-test-coverage/impl-plan.md` (new — this file)

No production source files modified.

## Key tradeoffs

- **Per-symbol coverage bar over a blanket %** — pins the extraction's actual contract; harder to game than a coverage threshold (D4).
- **Direct import over integration** — faster, isolates failures to the module under test, survives `createApp` wiring churn; cost is some stub-setup duplication (D3).
- **Raw SQL read-back for audit retrieval** — couples the test to the `ai_chat_audit_events` schema (migration `003`); desired signal if the schema changes (D6).
- **`PipelineContext` / `CopilotProxyRequestHandle` stubs** — the adapter depends on `getEffectiveRequestedModel` (real production call) and the translator factories (real imports). Stubbing only the registry/handle keeps the adapter's own logic under test without a full app boot.
- **Singleton `collectMetrics` over a fresh instance** — tests the real production contract; `reset()` isolates values (D5).

## Open questions

None. The Stage-1 spec resolved all three round-1 open questions against `develop @ c0f7d83b` (extraction landed, metrics/audit modules exist, base snapshot confirmed).
