## Why

Workspace usage tracking is completely non-functional today. The `extractUsageFromReply()` function (`src/workspace/usage.ts:106`) is an explicit stub returning `undefined` — its own comment admits "Fastify's `onResponse` hook doesn't expose the serialized payload." The `recordRequestUsage()` function (line 123) is exported but **never called** from any route handler. As a result, the `onResponse` hook in `registerUsageTracking` (`src/workspace/usage.ts:45`) records every successful model request with `promptTokens: 0`, `completionTokens: 0`, `totalTokens: 0` — only the request count is meaningful. Workspace usage summaries (`getUsageSummary`, `getUsageByModel`, `getDailyUsage` in `src/workspace/storage.ts`) all aggregate zeros for token columns and cost.

The upstream response data is available at the point where route handlers process it — for non-streaming responses the full upstream body is in hand before `reply.send()`, and for streaming responses the final SSE chunk often carries a `usage` object. The AI Chat route handler already parses `prompt_tokens`/`completion_tokens`/`total_tokens` from the upstream body (`src/routes/ai-chat.ts:1137-1140`) but stores them only in the AI Chat message table, never threading them to `recordRequestUsage()`. The three inference surfaces (`/v1/responses`, `/v1/messages`, `/v1/chat/completions`) go through the shared `request-pipeline.ts` which has the upstream response object at the non-streaming branch (`request-pipeline.ts:818-829`) and the stream at the streaming branch (`request-pipeline.ts:749-765`) — but neither branch calls `recordRequestUsage()`.

## What Changes

- **Replace the `extractUsageFromReply` stub** with a functional `extractUsageFromBody` helper that reads the `usage` object from a parsed upstream response body. Remove the dead `extractUsageFromReply` entirely — the `onResponse` hook cannot access the serialized payload, so the stub is architecturally wrong, not just unimplemented.

- **Wire `recordRequestUsage()` calls into the three inference surfaces and the AI Chat route.** Route handlers (not the `onResponse` hook) SHALL call `recordRequestUsage()` after receiving the upstream response, because that is the point where the `usage` object is available. The `onResponse` hook is retained for request counting (it fires for every successful response, including paths where route-specific usage extraction might fail) but it SHALL NOT attempt to extract token usage from the reply.

- **Handle streaming responses** by extracting usage from the final SSE chunk. For Chat Completions upstream surfaces, the `stream_options: { include_usage: true }` flag causes the final chunk to carry a `usage` object. The stream translators already parse usage from chunks (see `src/translation/stream.ts:363-364` for the Responses stream translator and `src/translation/anthropic/stream.ts:416-417` for the Anthropic translator). The pipeline's streaming branch SHALL capture usage from the stream completion and call `recordRequestUsage()`.

- **Handle the count-tokens endpoint** (`/v1/messages/count_tokens`). Today this is a local estimation (`responses.ts:519-525`) that makes no upstream call — it SHALL record usage with zero tokens (or the estimated token count if available) via `recordRequestUsage()`.

- **Make usage recording best-effort.** All `recordRequestUsage()` calls SHALL be wrapped in try/catch so a storage failure (DB write error, serialization issue) does not fail the user's request. The existing `onResponse` hook already follows this pattern informally (it silently records zeros); the new path SHALL explicitly catch and log errors.

## Capabilities

### New Capabilities
- `workspace-usage-tracking`: Per-workspace token usage and cost tracking for all inference surfaces. Captures `prompt_tokens`, `completion_tokens`, and `total_tokens` from upstream responses (non-streaming and streaming) and records them via `recordRequestUsage()` alongside the model name, route, and estimated cost. Failures in usage recording do not affect request success.

### Modified Capabilities
- `workspace-rbac` (existing spec at `openspec/specs/workspace-rbac/spec.md`): The usage tracking requirements in the existing spec describe the `recordUsage()` storage interface and the `onResponse` hook. This change adds the `recordRequestUsage()` call path from route handlers as the primary token-tracking mechanism, while the `onResponse` hook continues to handle request counting.

## Impact

- **Usage tracking** (`src/workspace/usage.ts`): Remove `extractUsageFromReply` stub; add `extractUsageFromBody` helper; the `onResponse` hook in `registerUsageTracking` is simplified to request-counting only (no token extraction attempt); `recordRequestUsage` signature is unchanged.
- **Request pipeline** (`src/routes/request-pipeline.ts`): The non-streaming branch (line 818-829) and streaming branch (line 749-765) SHALL thread usage data to `recordRequestUsage()` after the upstream response/stream is processed. The pipeline needs access to the `WorkspaceStorage` instance and the workspace context (`request.workspace`) to call `recordRequestUsage()`.
- **Surface strategies** (`src/routes/responses.ts`): The three `Surface` strategies and the count-tokens handler SHALL participate in usage recording. The surface MAY expose a `extractUsage(response)` hook so the pipeline can extract usage in a surface-specific way (Chat Completions uses `usage.prompt_tokens`/`completion_tokens`; Anthropic uses `usage.input_tokens`/`output_tokens`; Responses uses `usage.input_tokens`/`output_tokens`).
- **AI Chat route** (`src/routes/ai-chat.ts`): The non-streaming path (line 1137-1140) and streaming path (line 1270-1272) SHALL call `recordRequestUsage()` with the already-parsed token counts.
- **App wiring** (`src/app.ts:306-309`): `registerUsageTracking` is still wired here; the `WorkspaceStorage` instance SHALL also be available to the responses routes plugin for `recordRequestUsage()` calls.
- **Non-goal**: Changing the `WorkspaceStorage` interface, the `UsageRecord` entity, the pricing table, or the admin usage API endpoints. These are unchanged.
- **Non-goal**: Adding `stream_options: { include_usage: true }` to upstream requests automatically. That is an implementation detail for the Coder to decide; the spec only requires that IF the upstream provides usage in the stream, it SHALL be captured.
