## 1. Remove `extractUsageFromReply` stub and add `extractUsageFromBody` helper

- [x] 1.1 In `src/workspace/usage.ts`, delete the `extractUsageFromReply` function (lines 106-117) and its `UsageData` interface (lines 100-104) if not used elsewhere — the interface MAY be kept if `recordRequestUsage` references it
- [x] 1.2 Add `export function extractUsageFromBody(body: Record<string, unknown>): UsageData | undefined` to `src/workspace/usage.ts` that reads `usage.prompt_tokens` / `completion_tokens` / `total_tokens` from a Chat Completions response body; returns `undefined` if no `usage` object; defaults missing fields to 0; computes `totalTokens = promptTokens + completionTokens` when `total_tokens` is absent but both component fields are present
- [x] 1.3 Export the `UsageData` interface so `extractUsageFromBody` callers and the `Surface.extractUsage` hook can reference it
- [x] 1.4 Update the `onResponse` hook in `registerUsageTracking` (line 73) to stop calling `extractUsageFromReply` — set `promptTokens`, `completionTokens`, `totalTokens` to 0 directly (the hook is request-counting only)
- [x] 1.5 Update the `onResponse` hook to check `request.usageRecorded` — if `true`, skip recording (dedup); if `false`/`undefined`, record a zero-token entry as fallback
- [x] 1.6 Declare `usageRecorded?: boolean` in the Fastify module augmentation in `src/workspace/context.ts` (alongside the existing `workspace` and `workspaceModelConfig` declarations at line 13-18)
- [x] 1.7 Verify no other code references `extractUsageFromReply` (grep the codebase)

## 2. Add `extractUsage` hook to the `Surface` strategy interface

- [x] 2.1 In `src/routes/request-pipeline.ts`, add an optional `extractUsage?(response: unknown): UsageData | undefined` method to the `Surface<P>` interface (line 168); import `UsageData` from `../workspace/usage.js`
- [x] 2.2 In `src/routes/responses.ts`, implement `extractUsage` on the **Chat Completions surface** (`chatCompletionsSurface`, line 428): the pipeline passes the raw upstream response BEFORE translation; for a `chat-completions` upstream (passthrough, the v1 default), the response is a `ChatCompletionResponse` — read `response.usage.prompt_tokens` / `completion_tokens` / `total_tokens`; compute `totalTokens = prompt + completion` if `total_tokens` is absent
- [x] 2.3 In `src/routes/responses.ts`, implement `extractUsage` on the **Responses surface** (`responsesSurface`, line 276): the pipeline passes the raw upstream response; for a `chat-completions` upstream (pivot, v1 default), the response is a `ChatCompletionResponse` — read `response.usage.prompt_tokens` / `completion_tokens` / `total_tokens` (the CC pivot shape, NOT Responses-native fields). For a `responses` upstream (passthrough, future), read `response.usage.input_tokens` / `output_tokens` / `total_tokens`
- [x] 2.4 In `src/routes/responses.ts`, implement `extractUsage` on the **Anthropic surface** (`anthropicSurface`, line 346): same as Responses — for `chat-completions` upstream (v1 default), read CC pivot `prompt_tokens` / `completion_tokens` / `total_tokens`. For `anthropic-messages` upstream (passthrough, future), read `input_tokens` / `output_tokens` and compute `total`
- [x] 2.5 Pin in design: `extractUsage` receives the raw upstream response BEFORE `responseFromCanonical` translation. The surface implementation MUST handle the upstream's wire format for each `upstreamSurface` it may be paired with. In v1, all upstream surfaces are `chat-completions`, so every `extractUsage` reads CC pivot fields

## 3. Wire `WorkspaceStorage` into the pipeline context

- [x] 3.1 In `src/routes/request-pipeline.ts`, add `storage?: WorkspaceStorage` to the `PipelineContext` interface (line 221); import `WorkspaceStorage` from `../workspace/storage.js` and `UsageData`/`recordRequestUsage` from `../workspace/usage.js`
- [x] 3.2 In `src/routes/responses.ts`, pass `storage` into `createRequestPipeline` when constructing the pipeline (line 257); the storage instance is available via the plugin options — thread it through `ResponsesRoutesOptions`
- [x] 3.3 In `src/app.ts`, ensure the `WorkspaceStorage` instance is passed to the responses routes plugin options (check existing wiring at line 306-309; may need to add `storage: workspaceStorage` to the plugin options)

## 4. Wire non-streaming usage recording in the pipeline

- [x] 4.1 In `src/routes/request-pipeline.ts`, after the non-streaming branch receives the upstream response (line 818-829) and before `reply.code(200).send(...)`, call `surface.extractUsage?.(upstreamResponse)` to get usage data — note: `extractUsage` receives the raw upstream response BEFORE `responseFromCanonical` translation
- [x] 4.2 If `ctx.storage` is present AND `request.workspace` is set, call `recordRequestUsage()` with the extracted usage (or zeros if `extractUsage` returned `undefined` or the surface has no `extractUsage` hook)
- [x] 4.3 After successful `recordRequestUsage()`, set `request.usageRecorded = true` so the `onResponse` hook skips dedup
- [x] 4.4 Wrap the `recordRequestUsage()` call in a try/catch that logs at `warn` level with `{ requestId, workspaceId, error }` and swallows the error; do NOT set `request.usageRecorded` if the call threw (so the `onResponse` hook fires as fallback)
- [x] 4.5 Apply this to all three pipeline branches: copilot-proxy (line 585-588), chain (line 646-657), and direct-model (line 818-829) — the copilot-proxy and chain branches also have the upstream response in hand at their non-streaming paths

## 5. Wire streaming usage recording in the pipeline via translator side-channel

- [x] 5.1 In the stream translator classes (`ChatCompletionStreamTranslator` at `src/translation/stream.ts:181`, `AnthropicMessageStreamTranslator` at `src/translation/anthropic/stream.ts:198`, and the reverse translators), expose the accumulated `usage` field via a public `getUsage()` getter or make the `usage` field public — it is currently `private` (see `stream.ts:189`, `stream.ts:806`, `anthropic/stream.ts:210`, `anthropic/stream.ts:551`)
- [x] 5.2 In `src/routes/stream-helpers.ts`, modify `driveStreamTranslator` (line 78) to accept an optional `onUsage?: (usage: ChatCompletionUsage) => void` callback; after the translator's `flush()` completes, if `translator.getUsage()` returns a value, call `onUsage(usage)`
- [x] 5.3 Thread the `onUsage` callback through `streamFromCanonical` callers: `translateStream` (line 114), `translateAnthropicStream` (line 124), `translateCopilotResponseStream` (line 93), `translateCopilotAnthropicStream` (line 104), `translateWithStreamTranslator` (line 142) — each gains an optional `onUsage` parameter passed to `driveStreamTranslator`
- [x] 5.4 For passthrough (identity) surfaces where no translator is used (Chat Completions surface on `chat-completions` upstream), the raw upstream stream IS Chat Completions SSE chunks — the pipeline SHALL wrap the `AsyncIterable` in a pass-through generator that parses each `data:` line for `usage` JSON (reusing `extractUsageFromBody` on each SSE data payload) and captures the final usage
- [x] 5.5 In `src/routes/request-pipeline.ts`, for the streaming branches (copilot-proxy line 568-583, chain line 613-643, direct-model line 737-809), after the stream completes, if `ctx.storage` is present AND `request.workspace` is set, call `recordRequestUsage()` with the accumulated usage (or zeros if none was seen); set `request.usageRecorded = true`; wrap in try/catch with `warn` log
- [x] 5.6 Ensure the wrapper does not modify stream content or timing — it is a pure observer

## 6. Wire AI Chat route usage recording

- [x] 6.1 In `src/routes/ai-chat.ts`, import `recordRequestUsage` and `extractUsageFromBody` from `../workspace/usage.js`
- [x] 6.2 For the non-streaming path (after line 1140 where usage is parsed), check if `request.workspace` is set; if so, call `recordRequestUsage()` with the parsed `inputTokens`/`outputTokens`/`totalTokens` (or zeros if any are null); wrap in try/catch with `warn` log; set `request.usageRecorded = true` on success
- [x] 6.3 For the streaming path (after line 1272 where `streamResult.usage` is available), check if `request.workspace` is set; if so, call `recordRequestUsage()` with `streamResult.usage` values (or zeros if `streamResult.usage` is null); wrap in try/catch with `warn` log; set `request.usageRecorded = true` on success
- [x] 6.4 Ensure the AI Chat route has access to `WorkspaceStorage` — check if `request.workspace` is already available via the workspace context hook; if storage is not directly accessible, thread it through the AI Chat routes options or use `request.workspace.id` with a storage instance passed via Fastify plugin decoration

## 7. Wire count-tokens endpoint usage recording

- [x] 7.1 In `src/routes/responses.ts`, the `anthropicCountTokensHandler` (line 504-525) SHALL call `recordRequestUsage()` when `request.workspace` is set; pass `{ promptTokens: estimateAnthropicInputTokens(normalizedRequest), completionTokens: 0, totalTokens: estimateAnthropicInputTokens(normalizedRequest) }` — the estimated input token count SHALL be recorded as `promptTokens`
- [x] 7.2 Set `request.usageRecorded = true` after successful recording
- [x] 7.3 Wrap in try/catch with `warn` log; do NOT set `usageRecorded` if the call threw
- [x] 7.4 Ensure the handler has access to `WorkspaceStorage` (threaded through plugin options per task 3.2)

## 8. Verification

- [x] 8.1 Write tests verifying `extractUsageFromBody` correctly parses Chat Completions usage (full, partial, absent)
- [x] 8.2 Write tests verifying each surface's `extractUsage` correctly parses the CC pivot response shape (v1 default upstream); verify the raw upstream response is passed (before translation)
- [x] 8.3 Write an integration test: send a non-streaming `/v1/chat/completions` request with workspace context; verify `storage.recordUsage()` is called with real token data; verify `request.usageRecorded` is set; verify the `onResponse` hook does NOT double-record
- [x] 8.4 Write an integration test: send a streaming `/v1/chat/completions` request with workspace context; verify `recordUsage()` is called with stream-extracted usage via translator side-channel
- [x] 8.5 Write a test: usage recording failure does not fail the request (mock storage to throw, verify response is still 200); verify `request.usageRecorded` is NOT set (so `onResponse` fallback fires)
- [x] 8.6 Write a test: request without workspace context does not call `recordUsage()`; verify the `onResponse` hook fires as fallback (zero-token record)
- [x] 8.7 Write a test: count-tokens endpoint records estimated input tokens as `promptTokens` (not zeros)
- [x] 8.8 Run `pnpm test` and `pnpm run typecheck`; verify no regressions
- [x] 8.9 Run `openspec validate workspace-usage-tracking` and verify the change passes validation
