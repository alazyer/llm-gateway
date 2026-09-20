## Context

`src/workspace/usage.ts` provides two entry points for workspace usage tracking:

1. `registerUsageTracking(app, options)` — a Fastify `onResponse` hook that fires on every successful model route request. It calls `extractUsageFromReply(reply)` (line 73) which always returns `undefined`, so it records zero tokens every time. It does record the request count correctly.

2. `recordRequestUsage(storage, workspaceId, model, route, usage)` (line 123) — a function that calls `storage.recordUsage()` with real token data and computes `estimateCostUsd()`. This function is exported but never imported or called anywhere in the codebase.

The three inference surfaces (`/v1/responses`, `/v1/messages`, `/v1/chat/completions`) all flow through the shared request pipeline (`src/routes/request-pipeline.ts`). The pipeline has two branches:

- **Non-streaming** (line 818-829): calls `client.createCompletion()`, gets the full upstream response object, then calls `translators.responseFromCanonical(upstreamResponse, modelOpts)` and sends it. The upstream response (a `ChatCompletionResponse` or surface-native shape) contains a `usage` object at this point.

- **Streaming** (line 749-765): calls `client.createCompletionStream()`, gets a `ReadableStream<Uint8Array>`, wraps it in `translators.streamFromCanonical(upstreamStream, modelOpts)` which returns an `AsyncIterable<string | Uint8Array>`, and pipes it to `reply.send()`. The stream translators already parse `usage` from SSE chunks internally (see `src/translation/stream.ts:363-364` and `src/translation/anthropic/stream.ts:416-417`), but they use it only to stamp the final translated frame — they don't expose it to the pipeline for workspace recording.

The AI Chat route (`src/routes/ai-chat.ts`) is a separate surface that does NOT go through the shared pipeline. It has its own upstream call and already parses usage at lines 1137-1140 (non-streaming) and 1270-1272 (streaming).

This design is authored against the real source on `develop`. All identifiers are pinned to file:line and verified against the working tree.

## Goals

- Real token usage data in workspace usage records (not zeros).
- Coverage of all four paths: three inference surfaces (via the pipeline) + AI Chat route.
- Both streaming and non-streaming paths.
- Best-effort recording that never fails a user request.
- Minimal surface-area change to the pipeline and surface strategy interfaces.

## Non-Goals

- Changing the `WorkspaceStorage` interface or `UsageRecord` entity.
- Changing the pricing table or cost estimation formula.
- Automatically setting `stream_options: { include_usage: true }` on upstream requests (implementation detail for the Coder).
- Adding usage tracking to the Copilot proxy or chain execution paths (those branches also go through the pipeline but have different upstream response shapes; covering them is a follow-up).

## Decisions

### D1 — Route handlers call `recordRequestUsage()`, not the `onResponse` hook

**Decision:** The pipeline and AI Chat route handlers SHALL call `recordRequestUsage()` directly. The `onResponse` hook SHALL NOT attempt to extract token usage.

**Rationale:** The `onResponse` hook fires after `reply.send()` — at that point the serialized payload is gone (Fastify does not expose it in `onResponse`). The stub `extractUsageFromReply` was an architectural mistake: it tried to solve the problem from the wrong lifecycle phase. The upstream response object is available in the route handler before `reply.send()`, so usage extraction must happen there.

The `onResponse` hook is retained for request counting (it fires reliably for every successful response, including paths where route-handler usage extraction might fail). It SHALL record zero tokens — it is a fallback counter, not a token tracker.

### D2 — Surface-specific usage extraction via a new `extractUsage` hook on the `Surface` strategy

**Decision:** The `Surface` interface (`src/routes/request-pipeline.ts:168`) SHALL gain an optional `extractUsage?(response: unknown): UsageData | undefined` method. The pipeline calls `surface.extractUsage?.(upstreamResponse)` passing the **raw upstream response BEFORE translation** — i.e., the object returned by `client.createCompletion()` at line 818, before `translators.responseFromCanonical()` is called. This means:

- **Chat Completions surface on a `chat-completions` upstream (passthrough):** `upstreamResponse` is a `ChatCompletionResponse`; `extractUsage` reads `response.usage.prompt_tokens` / `completion_tokens` / `total_tokens`.
- **Responses surface on a `chat-completions` upstream (pivot):** `upstreamResponse` is a `ChatCompletionResponse` (the pivot shape); `extractUsage` reads `response.usage.prompt_tokens` / `completion_tokens` / `total_tokens` — the CC pivot shape, NOT the Responses-native shape. The surface knows its upstream speaks CC pivot.
- **Anthropic surface on a `chat-completions` upstream (pivot):** Same as above — `upstreamResponse` is `ChatCompletionResponse`; `extractUsage` reads CC pivot usage fields.
- **Responses surface on a `responses` upstream (passthrough):** `upstreamResponse` is a Responses-native response; `extractUsage` reads `response.usage.input_tokens` / `output_tokens` / `total_tokens`.
- **Anthropic surface on an `anthropic-messages` upstream (passthrough):** `upstreamResponse` is an Anthropic-native response; `extractUsage` reads `response.usage.input_tokens` / `output_tokens` and computes `total_tokens`.

This is pinned: `extractUsage` receives the raw upstream response, never the translated response. The surface implementation MUST handle the upstream's wire format for each `upstreamSurface` it may be paired with. In v1, all upstream surfaces are `chat-completions`, so every `extractUsage` implementation reads CC pivot usage fields (`prompt_tokens` / `completion_tokens` / `total_tokens`). The surface-native field names (`input_tokens` / `output_tokens`) only apply on the diagonal (passthrough) path, which is not yet exercised in v1.

**Rationale:** The pipeline calls `extractUsage` at the point where it has the upstream response in hand (line 818 for direct-model, equivalent for copilot-proxy/chain). Passing the pre-translation response is simpler — no need to wait for `responseFromCanonical` to run, and the upstream response shape is well-defined by the upstream surface. Passing the post-translation response would couple `extractUsage` to each surface's translated output shape, which varies by (surface × upstream) pair and is harder to reason about.

**Alternative considered:** Passing the translated response (after `responseFromCanonical`). Rejected because the translated shape varies by surface pair and the surface would need to know its own output format for usage extraction, which is backwards — the surface should know the upstream's format.

### D3 — Pipeline needs access to `WorkspaceStorage`

**Decision:** The `PipelineContext` interface (`src/routes/request-pipeline.ts:221`) SHALL gain an optional `storage?: WorkspaceStorage` field. When present and `request.workspace` is set, the pipeline SHALL call `recordRequestUsage()` after processing the upstream response.

**Rationale:** The pipeline is the single shared code path for all three inference surfaces. If usage recording is wired in the pipeline, all three surfaces get coverage with one change. The alternative (wiring in each surface handler) would require three separate changes and is more fragile.

The `storage` field is optional so the pipeline works unchanged when workspace tracking is disabled (no workspace, no storage, no recording).

### D4 — Streaming usage extraction via translator side-channel

**Decision:** The stream translators (`ChatCompletionStreamTranslator` at `src/translation/stream.ts:181`, `AnthropicMessageStreamTranslator` at `src/translation/anthropic/stream.ts:198`, and the reverse translators) already accumulate `usage` internally as a `private` field. These translators SHALL expose a public `getUsage(): ChatCompletionUsage | undefined` getter (or a public `usage` field) so the pipeline can read the accumulated usage after the stream completes.

The `streamFromCanonical` function in each surface strategy returns an `AsyncGenerator<string | Uint8Array>`. The pipeline SHALL wrap this generator in a pass-through that:
1. Yields each frame to the client unchanged.
2. After the generator completes (or errors), reads the translator's accumulated usage via the side-channel.
3. Calls `recordRequestUsage()` with the extracted usage (or zeros if none was seen).

The translator instance is created inside the surface strategy's `streamFromCanonical` closure (e.g., `src/routes/stream-helpers.ts:118` creates `createChatCompletionStreamTranslator(options)` inside `driveStreamTranslator`). To expose the translator to the pipeline, the `streamFromCanonical` return type SHALL be extended to include the translator instance, OR `streamFromCanonical` SHALL accept an optional `onUsage` callback that the translator calls when usage is finalized.

**Preferred approach: `onUsage` callback.** The `streamFromCanonical` signature gains an optional second parameter `onUsage?: (usage: ChatCompletionUsage) => void`. The `driveStreamTranslator` helper (`src/routes/stream-helpers.ts:78`) passes this callback to the translator, which calls it in `complete()` after stamping the final frame's usage. This avoids changing the translator's return type and keeps the translator lifecycle unchanged — the callback is a side-channel that fires once, at completion.

For passthrough (identity) surfaces where no translator is used (e.g., Chat Completions surface on a `chat-completions` upstream), the raw upstream stream IS Chat Completions SSE chunks. The pipeline SHALL use the shared `extractUsageFromSseChunk` helper (a lightweight SSE line-parser that reads `usage` from `data:` JSON) to capture usage from the final chunk. This helper is the same `extractUsageFromBody` applied to each SSE `data:` payload.

**Why not re-parse the translator's output:** The grill correctly identifies that re-parsing translated output for data the translator already parsed is redundant. The translators already have the `usage` value in hand at `complete()` time — the side-channel simply exposes it without re-parsing. The passthrough path has no translator, so a lightweight SSE parse is the only option there (and it operates on raw upstream chunks, not translated output).

**Alternative considered (rejected):** Having the stream translators return an `{ stream, usage }` tuple. This changes the `CanonicalTranslators.streamFromCanonical` return type, which is a breaking change to the interface used by all three surfaces.

### D5 — Error handling: try/catch around all `recordRequestUsage()` calls

**Decision:** Every call to `recordRequestUsage()` SHALL be wrapped in a try/catch that logs the error at `warn` level and swallows it. The user's response (already sent for streaming, or about to be sent for non-streaming) SHALL NOT be affected.

**Rationale:** Usage tracking is observability, not correctness. A DB write failure in the usage table should never cause a 500 on a model request. The existing `onResponse` hook already silently swallows errors (it records zeros), so this pattern is established.

### D6 — The `onResponse` hook SHALL skip requests already recorded by route handlers (dedup)

**Decision:** The `onResponse` hook in `registerUsageTracking` is retained as a fallback counter, but SHALL skip recording when the route handler has already recorded usage for this request. A `request.__usageRecorded` boolean flag (set on the Fastify request object by `recordRequestUsage()` or by the pipeline before calling it) signals to the hook that the route handler has already handled usage recording.

**Mechanism:** `recordRequestUsage()` (or the pipeline's usage-recording wrapper) SHALL set `request.__usageRecorded = true` after successfully calling `storage.recordUsage()`. The `onResponse` hook SHALL check this flag and skip if true. If the route handler failed to record (exception caught, workspace not set, storage absent), the flag is not set, and the `onResponse` hook fires as the fallback — recording a zero-token entry so the request is still counted.

This avoids the double-counting problem entirely: `getUsageSummary().totalRequests` reflects the actual number of requests, `getUsageByModel()` counts are correct, and `getDailyUsage()` is correct. The hook remains a safety net for code paths not yet wired.

**Type declaration:** The `__usageRecorded` flag SHALL be declared in the Fastify module augmentation in `src/workspace/context.ts` (where `workspace` and `workspaceModelConfig` are already declared) as `usageRecorded?: boolean`. The property name in source is `request.usageRecorded` (no `__` prefix — that was illustrative).

**Alternative considered:** Removing the `onResponse` hook entirely. Rejected because it loses the fallback for unwired paths. The dedup flag gives us the fallback without the double-count.

### D7 — `extractUsageFromBody` helper for the AI Chat route

**Decision:** A standalone `extractUsageFromBody(body: Record<string, unknown>): UsageData | undefined` function SHALL be added to `src/workspace/usage.ts`. This helper reads `usage.prompt_tokens` / `completion_tokens` / `total_tokens` from a Chat Completions response body. The AI Chat route (which already has the parsed body) SHALL use it.

**Rationale:** The AI Chat route does not go through the shared pipeline, so it needs its own extraction call. The helper is shared (not inlined) because the same Chat Completions usage shape is used by the pipeline's Chat Completions surface strategy and the AI Chat route. Putting it in `usage.ts` keeps all usage-extraction logic in one module.

### D8 — Total tokens fallback: `promptTokens + completionTokens` when upstream omits `total_tokens`

**Decision:** When the upstream response provides `prompt_tokens` and `completion_tokens` but not `total_tokens`, `extractUsageFromBody` and the surface `extractUsage` hooks SHALL compute `totalTokens = promptTokens + completionTokens`.

**Rationale:** Some providers (notably OpenAI's streaming final chunk) omit `total_tokens` in certain response shapes. Computing it is trivial and ensures the `totalTokens` field is never zero when the component fields are non-zero.
