# Implementation Plan: Workspace Usage Tracking

## Overview

Wire real token-usage data into workspace usage records across all four paths:
three inference surfaces (via the shared pipeline) + the AI Chat route. Both
streaming and non-streaming. Best-effort recording that never fails a request.

The plan follows the 8-task dependency graph from `tasks.md`. Tasks 1 and 2 are
independent; Task 3 depends on Task 1; Tasks 4–5 depend on Tasks 2+3; Task 6
depends on Task 1; Task 7 depends on Task 3; Task 8 is last.

---

## Step 1 — Remove `extractUsageFromReply` stub, add `extractUsageFromBody` helper, update dedup

**Execution type:** modify
**Depends on:** none
**Parallelizable with:** Step 2

### Files

- `src/workspace/usage.ts`
- `src/workspace/context.ts`

### Changes

**`src/workspace/usage.ts`:**

1. Delete `extractUsageFromReply` function (lines 106–117).
2. Change `interface UsageData` (lines 100–104) from non-exported to
   `export interface UsageData` so callers (Surface hook, AI Chat route) can
   reference the type.
3. Add `export function extractUsageFromBody(body: Record<string, unknown>): UsageData | undefined`:
   - Read `body.usage` as `Record<string, unknown> | undefined`.
   - If absent or not an object, return `undefined`.
   - Read `prompt_tokens`, `completion_tokens`, `total_tokens`; coerce each to
     `number` via `typeof` guard, default `0`.
   - If `total_tokens` is `0` (missing) but both `prompt_tokens` and
     `completion_tokens` are non-zero, compute
     `totalTokens = promptTokens + completionTokens` (design D8).
4. Update `registerUsageTracking`'s `onResponse` hook (line 73):
   - Remove the `extractUsageFromReply(reply)` call and the `promptTokens` /
     `completionTokens` / `totalTokens` variable derivation from it.
   - Set `promptTokens = 0`, `completionTokens = 0`, `totalTokens = 0` directly
     (request-counting only).
   - Add a dedup check at the top of the hook body (after the `isModelRoute`
     guard): `if (request.usageRecorded) { return; }` — skip recording when the
     route handler already recorded real usage.
   - The hook still records a zero-token entry when `request.usageRecorded` is
     not set (fallback for unwired paths).

**`src/workspace/context.ts`:**

5. Add `usageRecorded?: boolean` to the `FastifyRequest` interface in the
   `declare module "fastify"` block (line 14–17), alongside `workspace` and
   `workspaceModelConfig`.

### Verification

- `grep -r extractUsageFromReply src/` returns zero matches.
- `pnpm run typecheck` passes (the `usageRecorded` flag type-checks in both
  `usage.ts` and the pipeline).

---

## Step 2 — Add `extractUsage` hook to the `Surface` strategy interface

**Execution type:** modify
**Depends on:** none
**Parallelizable with:** Step 1

### Files

- `src/routes/request-pipeline.ts`
- `src/routes/responses.ts`

### Changes

**`src/routes/request-pipeline.ts`:**

1. Import `UsageData` type from `../workspace/usage.js`.
2. Add optional `extractUsage?(response: unknown): UsageData | undefined` to the
   `Surface<P>` interface (after `onStream406?`, line 217).
   - The pipeline calls `surface.extractUsage?.(upstreamResponse)` passing the
     **raw upstream response** before `responseFromCanonical` translation.

**`src/routes/responses.ts`:**

3. Implement `extractUsage` on `responsesSurface` (line 276):
   - For v1 (all upstreams are `chat-completions`), the upstream response is a
     `ChatCompletionResponse`. Read `response.usage.prompt_tokens` /
     `completion_tokens` / `total_tokens` (CC pivot shape).
   - Cast `response as { usage?: Record<string, unknown> }` and delegate to
     `extractUsageFromBody` (import from `../workspace/usage.js`).

4. Implement `extractUsage` on `anthropicSurface` (line 346):
   - Same as Responses surface — v1 upstream is CC pivot shape.

5. Implement `extractUsage` on `chatCompletionsSurface` (line 428):
   - Same — v1 upstream is CC pivot shape (passthrough diagonal).

   All three implementations are identical in v1 (they all read CC pivot usage
   fields). They can share the same inline logic: call `extractUsageFromBody`
   on the raw response cast as `Record<string, unknown>`.

### Verification

- `pnpm run typecheck` passes — `Surface` interface updated, three surfaces now
  implement the optional hook.

---

## Step 3 — Wire `WorkspaceStorage` into the pipeline context

**Execution type:** modify
**Depends on:** Step 1

### Files

- `src/routes/request-pipeline.ts`
- `src/routes/responses.ts`
- `src/app.ts`

### Changes

**`src/routes/request-pipeline.ts`:**

1. Import `WorkspaceStorage` type from `../workspace/storage.js`.
2. Add `storage?: WorkspaceStorage` to the `PipelineContext` interface
   (line 221), after `unknownFieldCounters`.

**`src/routes/responses.ts`:**

3. Add `storage?: WorkspaceStorage` to `ResponsesRoutesOptions` (line 72).
4. Pass `storage` into `createRequestPipeline` (line 257):
   ```
   ...(options.storage ? { storage: options.storage } : {}),
   ```
   (conditional spread to satisfy `exactOptionalPropertyTypes`.)

**`src/app.ts`:**

5. Thread `workspaceStorage` into `routeOptions` (line 500–510):
   ```
   ...(config.workspace.enabled ? { storage: workspaceStorage } : {}),
   ```
   The `workspaceStorage` variable is already in scope (used at line 298 for
   `registerWorkspaceContext`).

### Verification

- `pnpm run typecheck` passes.
- When `config.workspace.enabled` is false, `storage` is absent — pipeline
  behavior unchanged.

---

## Step 4 — Wire non-streaming usage recording in the pipeline

**Execution type:** modify
**Depends on:** Steps 2, 3

### Files

- `src/routes/request-pipeline.ts`

### Changes

Add a helper function inside `createRequestPipeline` (or inline at each branch):

```ts
function recordUsageFromPipeline(
  request: FastifyRequest,
  surface: Surface,
  upstreamResponse: unknown,
  model: string,
  route: string,
): void {
  if (!ctx.storage || !request.workspace) return;
  const usage = surface.extractUsage?.(upstreamResponse)
    ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  try {
    recordRequestUsage(ctx.storage, request.workspace.id, model, route, usage);
    request.usageRecorded = true;
  } catch (error) {
    ctx.log.warn({ requestId: request.id, workspaceId: request.workspace.id, error }, "Usage recording failed.");
  }
}
```

Import `recordRequestUsage` from `../workspace/usage.js` at the top of the file.

Call `recordUsageFromPipeline` at three non-streaming branch completion points:

1. **Copilot-proxy non-streaming** (after line 585, before `reply.code(200).send`):
   - `recordUsageFromPipeline(request, surface, copilotResponse, copilotModel.id, request.url.split("?")[0] ?? "")`

2. **Chain non-streaming** (after line 654, before `reply.code(200).send`):
   - `recordUsageFromPipeline(request, surface, upstreamResponse, chainModel, request.url.split("?")[0] ?? "")`

3. **Direct-model non-streaming** (after line 821, before `reply.code(200).send`):
   - `recordUsageFromPipeline(request, surface, upstreamResponse, selectedModel.name, request.url.split("?")[0] ?? "")`

The call is placed **before** `reply.send()` so `request.usageRecorded` is set
before the `onResponse` hook fires.

### Verification

- Non-streaming `/v1/chat/completions` with workspace context: `recordUsage`
  called with real tokens, `request.usageRecorded = true`.
- Non-streaming without workspace context: `recordUsage` NOT called, hook fires
  as fallback (zero tokens).
- Storage throws: error logged at `warn`, request still 200, `usageRecorded`
  NOT set (hook fires as fallback).

---

## Step 5 — Wire streaming usage recording in the pipeline via translator side-channel

**Execution type:** modify
**Depends on:** Steps 2, 3

### Files

- `src/translation/stream.ts`
- `src/translation/anthropic/stream.ts`
- `src/routes/stream-helpers.ts`
- `src/routes/request-pipeline.ts`

### Changes

**`src/translation/stream.ts`:**

1. Add `public getUsage(): ChatCompletionUsage | undefined` to
   `ChatCompletionStreamTranslator` (line 181):
   ```ts
   public getUsage(): ChatCompletionUsage | undefined { return this.usage; }
   ```
2. Add `public getUsage(): ChatCompletionUsage | undefined` to
   `ResponsesStreamToChatTranslator` (line 794):
   ```ts
   public getUsage(): ChatCompletionUsage | undefined { return this.usage; }
   ```

**`src/translation/anthropic/stream.ts`:**

3. Add `public getUsage(): ChatCompletionUsage | undefined` to
   `AnthropicMessageStreamTranslator` (line 195):
   ```ts
   public getUsage(): ChatCompletionUsage | undefined { return this.usage; }
   ```
4. Add `public getUsage(): ChatCompletionUsage | undefined` to
   `AnthropicStreamToChatTranslator` (line 539):
   ```ts
   public getUsage(): ChatCompletionUsage | undefined { return this.usage; }
   ```

**`src/routes/stream-helpers.ts`:**

5. Modify `driveStreamTranslator` (line 78) to accept an optional
   `onUsage` callback:
   ```ts
   async function* driveStreamTranslator(
     source: AsyncIterable<string | Uint8Array>,
     translator: {
       push(chunk: string | Uint8Array): string[];
       flush(): string[];
       getUsage?(): ChatCompletionUsage | undefined;
     },
     onUsage?: (usage: ChatCompletionUsage) => void,
   ): AsyncGenerator<string> {
     // ... existing push/flush loop ...
     if (onUsage) {
       const usage = translator.getUsage?.();
       if (usage) { onUsage(usage); }
     }
   }
   ```
   Import `ChatCompletionUsage` type from `../contracts.js`.

6. Thread `onUsage` through `translateStream`, `translateAnthropicStream`,
   `translateCopilotResponseStream`, `translateCopilotAnthropicStream`, and
   `translateWithStreamTranslator` — each gains an optional `onUsage`
   parameter passed to `driveStreamTranslator`.

**`src/routes/request-pipeline.ts`:**

7. For the **direct-model streaming branch** (line 737–809):
   - For translator-based paths (`streamFromCanonical` returns a generator that
     drives a translator), pass an `onUsage` callback through
     `streamFromCanonical`. This requires the `CanonicalTranslators` interface's
     `streamFromCanonical` signature to gain an optional third parameter
     `onUsage?: (usage: ChatCompletionUsage) => void`.
   - After the stream completes, call `recordUsageFromPipeline` (or equivalent)
     with the accumulated usage.

8. For **passthrough (identity) surfaces** (Chat Completions surface on
   `chat-completions` upstream, line 481–485):
   - `streamFromCanonical` is `readableStreamToAsyncIterable` — no translator.
   - Wrap the `AsyncIterable` in a pass-through generator that parses each SSE
     `data:` line for a `usage` JSON object (using `extractUsageFromBody` on
     each parsed SSE data payload). Capture the final usage.
   - The wrapper is a pure observer: it yields each chunk unchanged.

9. For the **copilot-proxy streaming branch** (line 568–583):
   - The `copilotStreamTranslator` path already uses a translator
     (`translateCopilotResponseStream` / `translateCopilotAnthropicStream`).
     Thread `onUsage` through the surface's `copilotStreamTranslator` hook.
   - For the raw copilot path (`createCopilotChatCompletionStream`), wrap in a
     pass-through observer (same as passthrough above).

10. For the **chain streaming branch** (line 613–643):
    - `streamFromCanonical` uses `translateStream` (translator-based). Thread
      `onUsage`.

11. After each streaming branch's `reply.send()`, record usage:
    ```ts
    if (ctx.storage && request.workspace) {
      try {
        recordRequestUsage(ctx.storage, request.workspace.id, model, route, usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
        request.usageRecorded = true;
      } catch (error) {
        ctx.log.warn({ requestId: request.id, workspaceId: request.workspace.id, error }, "Usage recording failed.");
      }
    }
    ```
    Note: for streaming, `reply.send()` returns before the stream is consumed.
    The `onUsage` callback fires when the stream completes (inside the
    generator). The recording must happen inside or after the `onUsage`
    callback, not synchronously after `reply.send()`.

    **Implementation approach:** The `onUsage` callback itself performs the
    `recordRequestUsage` call. If no usage was seen by stream end, the callback
    never fires — in that case the `onResponse` hook fires as fallback (records
    a zero-token entry). Alternatively, wrap the generator in a `finally` block
    that records zero tokens if `onUsage` never fired.

    **Preferred:** use a closure variable `let recorded = false`. The `onUsage`
    callback sets `recorded = true` and calls `recordRequestUsage`. A `finally`
    block on the wrapper generator checks `if (!recorded)` and calls
    `recordRequestUsage` with zeros. This covers the "no usage in stream" case.

### Verification

- Streaming `/v1/chat/completions` with usage in final chunk: `recordUsage`
  called with stream-extracted usage via translator side-channel.
- Streaming with no usage in stream: `recordUsage` called with zeros (via the
  `finally` fallback).
- Stream content and timing unmodified (pass-through observer).

---

## Step 6 — Wire AI Chat route usage recording

**Execution type:** modify
**Depends on:** Step 1

### Files

- `src/routes/ai-chat.ts`
- `src/app.ts`

### Changes

**`src/routes/ai-chat.ts`:**

1. Import `recordRequestUsage` and `extractUsageFromBody` from
   `../workspace/usage.js`.
2. Import `WorkspaceStorage` type from `../workspace/storage.js`.
3. Add `storage?: WorkspaceStorage` to `AiChatRoutesOptions` (line 188).
4. Store the storage reference in a closure variable accessible to the route
   handler.

**Non-streaming path** (after line 1140, after `totalTokens` is parsed):

5. After parsing `inputTokens` / `outputTokens` / `totalTokens` (which may be
   `null`), if `request.workspace` is set and `options.storage` is available:
   ```ts
   if (request.workspace && storage) {
     try {
       recordRequestUsage(storage, request.workspace.id, routedModel.stampedModel, "/api/ai-chat/messages", {
         promptTokens: inputTokens ?? 0,
         completionTokens: outputTokens ?? 0,
         totalTokens: totalTokens ?? (inputTokens ?? 0) + (outputTokens ?? 0),
       });
       request.usageRecorded = true;
     } catch (error) {
       request.log.warn({ requestId, workspaceId: request.workspace.id, error }, "Usage recording failed.");
     }
   }
   ```

**Streaming path** (after line 1272, after `streamResult.usage` is available):

6. After `streamResult` is parsed, if `request.workspace` is set and storage is
   available:
   ```ts
   if (request.workspace && storage) {
     try {
       recordRequestUsage(storage, request.workspace.id, routedModel.stampedModel, "/api/ai-chat/messages", {
         promptTokens: streamResult.usage?.inputTokens ?? 0,
         completionTokens: streamResult.usage?.outputTokens ?? 0,
         totalTokens: streamResult.usage?.totalTokens ?? 0,
       });
       request.usageRecorded = true;
     } catch (error) {
       request.log.warn({ requestId, workspaceId: request.workspace.id, error }, "Usage recording failed.");
     }
   }
   ```
   Place this after the `streamResult` is fully assembled (line ~1252) but
   before the response is sent, so `request.usageRecorded` is set before
   `onResponse` fires.

**`src/app.ts`:**

7. Thread `workspaceStorage` into `aiChatRouteOptions` (line 521–525):
   ```
   ...(config.workspace.enabled ? { storage: workspaceStorage } : {}),
   ```

### Verification

- AI Chat non-streaming with workspace: `recordUsage` called with parsed tokens.
- AI Chat streaming with workspace: `recordUsage` called with `streamResult.usage`.
- AI Chat without workspace: `recordUsage` NOT called.
- Usage recording failure: request still succeeds.

---

## Step 7 — Wire count-tokens endpoint usage recording

**Execution type:** modify
**Depends on:** Step 3

### Files

- `src/routes/responses.ts`

### Changes

**`src/routes/responses.ts`:**

In `anthropicCountTokensHandler` (line 504–525):

1. Import `recordRequestUsage` and `estimateAnthropicInputTokens` (already
   imported at line ~519 context — verify import path).
2. After computing `estimateAnthropicInputTokens(normalizedRequest)` (line 520),
   before `reply.code(200).send(...)`:
   ```ts
   if (request.workspace && options.storage) {
     try {
       const estimatedTokens = estimateAnthropicInputTokens(normalizedRequest);
       recordRequestUsage(options.storage, request.workspace.id, modelName, "/v1/messages/count_tokens", {
         promptTokens: estimatedTokens,
         completionTokens: 0,
         totalTokens: estimatedTokens,
       });
       request.usageRecorded = true;
     } catch (error) {
       log.warn({ requestId: request.id, workspaceId: request.workspace.id, error }, "Usage recording failed.");
     }
   }
   ```
   Note: `estimateAnthropicInputTokens` is already called at line 520 — reuse
   the result rather than computing twice.

### Verification

- Count-tokens with workspace: `recordUsage` called with
  `{ promptTokens: <estimate>, completionTokens: 0, totalTokens: <estimate> }`.
- Count-tokens without workspace: `recordUsage` NOT called.
- Recording failure: request still returns `input_tokens`.

---

## Step 8 — Verification (tests)

**Execution type:** new_file (test files)
**Depends on:** Steps 1–7

### Files

- `tests/workspace-usage.test.ts` (new)
- `tests/request-pipeline.test.ts` (modify — add usage tests)

### Test plan

**`tests/workspace-usage.test.ts`** — unit tests for `extractUsageFromBody`:

| Scenario | Input | Expected |
|---|---|---|
| Full usage object | `{ usage: { prompt_tokens: 42, completion_tokens: 58, total_tokens: 100 } }` | `{ promptTokens: 42, completionTokens: 58, totalTokens: 100 }` |
| Partial (no total) | `{ usage: { prompt_tokens: 42, completion_tokens: 58 } }` | `{ promptTokens: 42, completionTokens: 58, totalTokens: 100 }` (computed) |
| No usage object | `{ choices: [] }` | `undefined` |
| Usage is null | `{ usage: null }` | `undefined` |
| Missing fields | `{ usage: {} }` | `{ promptTokens: 0, completionTokens: 0, totalTokens: 0 }` |
| Non-number fields | `{ usage: { prompt_tokens: "abc" } }` | `{ promptTokens: 0, completionTokens: 0, totalTokens: 0 }` |

**`tests/request-pipeline.test.ts`** — integration tests via pipeline:

| Scenario | Setup | Assertion |
|---|---|---|
| Non-streaming CC with workspace | Mock upstream returns `{ usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 } }`; `request.workspace` set; `ctx.storage` set (InMemoryWorkspaceStorage) | `storage.recordUsage` called with `{ promptTokens: 100, completionTokens: 200, totalTokens: 300 }`; `request.usageRecorded === true` |
| Non-streaming without workspace | Same mock; `request.workspace` undefined | `recordUsage` NOT called; `onResponse` hook fires (zero tokens) |
| Non-streaming no usage in upstream | Mock returns `{ choices: [] }` (no usage); workspace set | `recordUsage` called with zeros; `request.usageRecorded === true` |
| Storage failure | Mock `storage.recordUsage` throws; workspace set | Error caught and logged at `warn`; request still 200; `request.usageRecorded` NOT set |
| Streaming CC with usage | Mock stream ends with usage chunk; workspace set | `recordUsage` called with stream-extracted usage; `request.usageRecorded === true` |
| Streaming no usage | Mock stream has no usage; workspace set | `recordUsage` called with zeros (via finally fallback) |
| Dedup: onResponse hook skips | Non-streaming with workspace; pipeline records | `getUsageSummary().totalRequests === 1` (not 2) |
| Dedup: onResponse fires as fallback | Storage throws; pipeline fails to record | `getUsageSummary().totalRequests === 1` (hook records zero tokens) |

### Additional verification

- `pnpm test` — all existing tests pass (no regressions in behavior).
- `pnpm run typecheck` — no type errors.
- `openspec validate workspace-usage-tracking` — change passes validation.

---

## Risk Mitigation

### Risk 1: Streaming usage timing

**Risk:** `reply.send()` returns before the stream is consumed, so
`request.usageRecorded` may not be set when `onResponse` fires.

**Mitigation:** The `onUsage` callback fires inside the generator (when the
translator flushes). The `recordRequestUsage` call happens inside that
callback, setting `request.usageRecorded = true` before the generator
completes. The `onResponse` hook fires after the response is fully sent (stream
drained), so the flag IS set by then. A `finally` block on the wrapper generator
handles the no-usage case (records zeros, sets flag).

### Risk 2: Dedup flag race condition

**Risk:** `request.usageRecorded` is set asynchronously inside the stream
generator; `onResponse` might fire before it's set.

**Mitigation:** `onResponse` fires after `reply.send()` completes, which means
the stream is fully drained. The generator's `finally` block (which sets the
flag for the zero-usage case) runs before the stream completes. So the flag is
always set before `onResponse` fires. If the stream errors mid-flight, the
`finally` block still runs, recording zeros and setting the flag.

### Risk 3: AI Chat route separate wiring

**Risk:** The AI Chat route does NOT go through the shared pipeline, so it needs
its own `recordRequestUsage` call. The storage instance must be threaded
through `AiChatRoutesOptions`.

**Mitigation:** Step 6 threads `storage` through `aiChatRouteOptions` in
`app.ts` (same pattern as Step 3 for `responsesRoutes`). The AI Chat route
already parses usage from the upstream body — it just needs to call
`recordRequestUsage` with those values.

### Risk 4: `exactOptionalPropertyTypes` strictness

**Risk:** The codebase uses `exactOptionalPropertyTypes: true`. Assigning
`undefined` to optional properties is a type error.

**Mitigation:** Use conditional spread (`...(cond ? { storage } : {})`) when
constructing option objects, matching the existing pattern at
`responses.ts:260–265`.

### Risk 5: Passthrough streaming (no translator)

**Risk:** The Chat Completions surface on a `chat-completions` upstream is a
passthrough — `streamFromCanonical` returns `readableStreamToAsyncIterable`
with no translator. The side-channel doesn't apply.

**Mitigation:** Step 5.4 wraps the passthrough `AsyncIterable` in a generator
that observes SSE `data:` lines for `usage` JSON. The wrapper yields each chunk
unchanged (pure observer). The parsing reuses `extractUsageFromBody` applied to
each parsed SSE data payload.
