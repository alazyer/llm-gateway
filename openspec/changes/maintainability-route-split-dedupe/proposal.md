## Why

`src/routes/responses.ts` is a **1319-line monolith** and the upstream-client layer is **triplicated**. Both are pure maintainability debt with no behavior change — but they make every error-mapping, streaming, and translation change touch 3–4 sites, and the `responses-route-split` capability spec is now materially out of sync with the code (it mandates modules that do not exist, and lists symbols in `error-senders.ts` that the implementation already replaced with a different design).

### Debt 1 — the `responses-route-split` spec is a lie

The archived `openspec/specs/responses-route-split/spec.md` (from change `2026-07-31-split-monolithic-responses`) mandates that `src/routes/responses.ts` be a thin registration module delegating to five extracted modules. The implementation only partially completed: `request-pipeline.ts` (shared control flow) and `error-senders.ts` were extracted, but four required modules do not exist:

- `src/routes/request-parsers.ts` — does not exist (parsers inline in `responses.ts:426-631`).
- `src/routes/model-records.ts` — does not exist (model-record builders inline, `responses.ts:93-391`).
- `src/routes/stream-helpers.ts` — does not exist (stream translation adapters inline, `responses.ts:393-689`).
- `src/routes/copilot-proxy-adapter.ts` — does not exist (copilot logic landed in `request-pipeline.ts:263-563` instead).

Worse, the spec's symbol lists are already stale: `error-senders.ts` was extracted but with a **unified** `sendRouteError` design, not the three named senders (`sendError`/`sendAnthropicError`/`sendOpenAiError`) the spec lists; and the copilot-proxy functions the spec expects in `copilot-proxy-adapter.ts` actually live in `request-pipeline.ts`. So the spec and the code have diverged in both directions — some mandated modules never got built, and the ones that did got a different shape than the spec describes.

### Debt 2 — upstream-client duplication

`ChatCompletionsClient` (`src/upstream/chat-completions-client.ts`), `ResponsesClient` (`src/upstream/responses-client.ts`), and `MessagesClient` (`src/upstream/messages-client.ts`) are near-identical 255–266-line files. Each independently defines:

- `toUpstreamError` (~65 lines) — the same SDK-error → `UpstreamHttpError`/`UpstreamTimeoutError` mapping, differing only in a log label (`/chat/completions`, `/responses`, `/v1/messages`).
- `resolveRequestOptions` — identical per-call options resolution.
- `applyRequestId` — identical, **with a subtle casing inconsistency**: `ChatCompletionsClient` and `MessagesClient` set `X-Request-ID` (capital `D`), `ResponsesClient` sets `X-Request-Id` (lowercase `d`). HTTP headers are case-insensitive so this is not a live bug today, but it is the kind of drift that a future case-sensitive intermediary would surface.
- The streaming-options block — the identical 7-line `{ timeoutMs?, abortSignal?, abortController? }` builder.

Separately, the SSE response-header 4-line block (`setSseHeaders(reply.code(200)).header("cache-control","no-cache, no-transform").header("connection","keep-alive").header("x-accel-buffering","no")`) is copy-pasted **4×**: three stream branches in `request-pipeline.ts` (`:884`, `:932`, `:1081`) plus `responses.ts:1003` (`anthropicSurface.onStream406`).

And `responses.ts` carries **four near-identical push/flush stream-driver generators** (`translateCopilotResponseStream`, `translateCopilotAnthropicStream`, `translateStream`, `translateAnthropicStream`) that differ only on two axes — the source iterator (copilot vs. upstream `ReadableStream`) and the translator factory (Responses-style vs. Anthropic-style) — plus a fifth, `translateWithStreamTranslator`, that already demonstrates the parameterized shape the other four should collapse into.

Finally, two `isRecord` functions exist with **different array semantics**: `src/shared.ts:8` rejects arrays (`!Array.isArray(value)`); `src/routes/request-pipeline.ts:755` accepts them. The latter carries a "Candidate 8" follow-up comment acknowledging the divergence.

### The cost

Every error-mapping or streaming change is a 3–4-site edit across the upstream clients, plus a sweep of the SSE-header block sites. A 1.3k-line `responses.ts` is hard to navigate, and the spec that documents its intended structure is wrong. This change pays down both debts in a single, behavior-preserving pass.

## What Changes

### Debt 1 — finish `responses-route-split`

Extract the four missing modules from `responses.ts` (and the copilot-proxy functions from `request-pipeline.ts`) as mechanical cut-paste, and **reconcile the `responses-route-split` spec** with the code as it actually stands:

- **`src/routes/request-parsers.ts`** (new) — receives the zod schemas (`requestBodySchema`, `metadataValueSchema`), the parsed-request type aliases, the three `parse*Request` functions, `wrapFieldErrors`, `buildTranslationOptions`, and the Responses validation predicates/type guards (`hasUsableInput`, `hasUsableInputItemContent`, `hasUsableMessageContent`, `hasAnthropicVersionHeader`, `getStatusFilter`, `formatZodError`, `isResponseInput`, `isResponseInputItem`, `isResponseMessageItem`, `isResponsesTool`, `isResponseContentPart`, `isResponseRole`).
- **`src/routes/model-records.ts`** (new) — receives `ModelRecord`, `AnthropicModelRecord`, and all `create*ModelRecord`/`create*ModelsList`/`getAllModelRecords`/`filterModelRecords`/`intersectChainModalities` builders.
- **`src/routes/stream-helpers.ts`** (new) — receives the four `translate*Stream` generators and `translateWithStreamTranslator`, plus the generic stream adapters `createReadableStreamFromAsyncIterable` and `readableStreamToAsyncIterable` (currently in `request-pipeline.ts`).
- **`src/routes/copilot-proxy-adapter.ts`** (new) — receives the copilot-proxy functions currently in `request-pipeline.ts` (`getAllowedCopilotPrefixes`, `isAllowedCopilotProxyModel`, `getCopilotProxyModelOrThrow`, `buildCopilotProxyRequest`, `dispatchCopilotProxyRequest`, `translateCopilotUsage`, `getCopilotErrorStatus`, `collectCopilotCompletion`, `createCopilotChatCompletionChunk`, `createCopilotChatCompletionStream`, `normalizeCopilotMaxTokens`).
- **`src/routes/responses.ts`** reduced to route registration + surface wiring + `withPerCallSettings` + `responsesRoutes`.
- **Spec reconciliation** — the `responses-route-split` MODIFIED delta corrects the stale symbol lists: `error-senders.ts` exports `sendRouteError` (unified), not the three named senders; the copilot-proxy functions live in `copilot-proxy-adapter.ts`, not `responses.ts`; and `stream-helpers.ts` additionally owns the generic stream adapters.

### Debt 2 — deduplicate the upstream clients

- **Shared `createUpstreamErrorMapper(label)` factory** (new, in `src/upstream/transport.ts`) — produces a `toUpstreamError` bound to a per-surface log label and a configured request-id header name, eliminating the ~65-line ×3 triplication. The factory is parameterized by `label` (e.g. `"/chat/completions"`) so log messages stay surface-specific; each client delegates to it.
- **Shared `resolveRequestOptions` + `applyRequestId`** (new, in `transport.ts`) — extracted once; each client calls the shared versions. The header-name casing inconsistency is fixed by making the header name a single shared constant (`X-Request-Id`), so all three clients emit the same casing.
- **`setStreamingHeaders(reply)` helper** (new, in `src/shared.ts`) — folds the 4-line SSE block into one call, applied at all 4 sites.
- **Stream-driver consolidation** — the four `translate*Stream` generators collapse into one parameterized driver in `stream-helpers.ts` (the existing `translateWithStreamTranslator` is the template), with thin surface-specific entry points preserved for call-site stability.
- **`isRecord` reconciliation** — rename the pipeline variant to `isRecordOrArray` (semantics: accepts arrays, intentionally, for the Responses unknown-field scan), keeping `shared.ts`'s `isRecord` (rejects arrays) as the strict default; update the one call site. The array-accepting behavior is verified intentional (the "Candidate 8" comment already documents it as preserved verbatim from original `responses.ts`).

## Capabilities

### Modified Capabilities

- `responses-route-split`: completes the four un-extracted modules (`request-parsers.ts`, `model-records.ts`, `stream-helpers.ts`, `copilot-proxy-adapter.ts`) and reconciles the spec's stale symbol lists with the code as it actually stands (unified `sendRouteError` in `error-senders.ts`; copilot-proxy functions sourced from `copilot-proxy-adapter.ts`, not `responses.ts`; `stream-helpers.ts` owning the generic stream adapters). The hard constraint remains: pure mechanical extraction, behavior-preserving, existing test suite as the acceptance gate.

### New Capabilities

- `upstream-client-dedup`: defines the shared error-mapper factory (`createUpstreamErrorMapper(label)`), the shared `resolveRequestOptions`/`applyRequestId` (with a single request-id header-name constant fixing the casing drift), the `setStreamingHeaders(reply)` SSE-header helper, the stream-driver consolidation, and the `isRecord`/`isRecordOrArray` reconciliation. Each native transport (`ChatCompletionsClient`, `ResponsesClient`, `MessagesClient`) delegates to the shared helpers; no client defines its own copy.

## Impact

- **Code**: 4 new route modules under `src/routes/` (`request-parsers.ts`, `model-records.ts`, `stream-helpers.ts`, `copilot-proxy-adapter.ts`); 2 new shared helpers in `src/upstream/transport.ts` (`createUpstreamErrorMapper`, `resolveRequestOptions`/`applyRequestId` + header constant); 1 new helper in `src/shared.ts` (`setStreamingHeaders`); 3 upstream clients slimmed to delegation; `responses.ts` reduced from ~1319 lines to the route-registration core; `request-pipeline.ts` slimmed by the copilot-proxy + stream-adapter extractions. No logic changes.
- **APIs**: No API changes. All routes, request/response shapes, error formats, SSE event sequences, and HTTP headers remain identical. The request-id header casing normalization (`X-Request-Id` everywhere) is the only externally observable delta and is semantically a no-op (HTTP headers are case-insensitive); it is called out explicitly in `design.md`.
- **Dependencies**: No new dependencies.
- **Config**: No config changes.
- **Tests**: Existing tests pass with import-path updates only. The test suite is the acceptance gate — see the behavior-preservation constraint in `design.md`.
- **Non-goals**: restructuring the three surface strategy objects (`responsesSurface`/`anthropicSurface`/`chatCompletionsSurface`) or the `getClient` cache (those stay inline in `responses.ts`); rewriting the OpenAI/Anthropic SDK call sites; changing the `unknown_field_mode` policy; consolidating `getEffectiveRequestedModel` with `resolveModel` (overlapping but not duplicated — left as a separate follow-up).
