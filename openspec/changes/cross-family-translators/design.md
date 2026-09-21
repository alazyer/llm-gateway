## Context

This change closes the v2 gap that `upstream-surface` (decision D5) deferred: the four cross-family pairs where neither the client surface nor the model's `upstreamSurface` is Chat Completions. Today they fall back through the Chat-Completions pivot via the `resolveClientSurface` hook. This document specifies how the direct Responses↔Anthropic translator pairs are composed, wired, and how the fallback is narrowed — without touching the pipeline core.

Vocabulary is defined in `CONTEXT.md` and reused from `openspec/changes/upstream-surface/design.md` (Surface, Upstream surface, Canonical surface/pivot). This change adds one term:

- **Cross-family pair** — a `(client surface × model upstreamSurface)` cell where neither side is Chat Completions. There are two pairs, each bidirectional: Responses-client ↔ Anthropic-native-upstream, and Anthropic-client ↔ Responses-native-upstream. These are the four cells the v1 capability routed through the pivot fallback; this change routes them through a direct, composed translator.

## Decisions

### D1. The cross-family translators compose the existing CC↔Responses and CC↔Anthropic translators through CC as an *internal* intermediate

There is no new wire-format mapping to author. The four existing translators — CC↔Responses (`src/translation/request.ts` `buildChatCompletionRequest` / `buildResponsesRequestFromChatCompletion`; `src/translation/response.ts` `translateChatCompletionResponse` / `translateResponsesResponseToChatCompletion`; `src/translation/stream.ts` `createChatCompletionStreamTranslator` / `createChatCompletionFromResponsesStreamTranslator`) and CC↔Anthropic (`src/translation/anthropic/request.ts` `buildChatCompletionRequestFromAnthropic` / `buildAnthropicRequestFromChatCompletion`; `src/translation/anthropic/response.ts` `translateChatCompletionResponseToAnthropic` / `translateAnthropicResponseToChatCompletion`; `src/translation/anthropic/stream.ts` `createAnthropicMessageStreamTranslator` / `createChatCompletionFromAnthropicStreamTranslator`) — already cover every leg. The cross-family pair is a composition:

| Pair | Request leg | Upstream transport | Response leg | Stream leg |
|---|---|---|---|---|
| Responses-client → Anthropic-native-upstream | `buildChatCompletionRequest` (Responses→CC) then `buildAnthropicRequestFromChatCompletion` (CC→Anthropic) | `MessagesClient` | `translateAnthropicResponseToChatCompletion` (Anthropic→CC) then `translateChatCompletionResponse` (CC→Responses) | `createChatCompletionFromAnthropicStreamTranslator` (Anthropic→CC) then `createChatCompletionStreamTranslator` (CC→Responses) |
| Anthropic-client → Responses-native-upstream | `buildChatCompletionRequestFromAnthropic` (Anthropic→CC) then `buildResponsesRequestFromChatCompletion` (CC→Responses) | `ResponsesClient` | `translateResponsesResponseToChatCompletion` (Responses→CC) then `translateChatCompletionResponseToAnthropic` (CC→Anthropic) | `createChatCompletionFromResponsesStreamTranslator` (Responses→CC) then `createAnthropicMessageStreamTranslator` (CC→Anthropic) |

Rationale: (a) the existing translators are already tested and field-faithful for their own pair; composing them avoids authoring a parallel Responses↔Anthropic mapping that would drift from the CC-mediated semantics; (b) D1 of `upstream-surface` already settled that CC is the pivot, not a neutral IR — using it as the internal intermediate for the cross-family composition is consistent with that decision; (c) the composition is a pure function chain with no shared mutable state across the two legs, so the two legs can be authored as independent adapters.

The composition is authored in a single new module `src/translation/cross-family.ts` that exports four adapter functions (one per direction: request, response, stream — two directions = six, grouped as two triples). Keeping it in one module (rather than inline in `responses.ts`) keeps the surface strategies declarative and lets the Verifier test the composition in isolation.

### D2. The upstream transport now honors the model's declared native surface

This is the load-bearing behavior change. On the v1 fallback path, `resolveClientSurface` rewrites the model's `upstreamSurface` to `"chat-completions"`, so `getClient` (`src/routes/responses.ts`) selects a `ChatCompletionsClient` and the upstream fetch is CC-shaped — regardless of the model's declared native surface. That is only correct when the upstream provider happens to also accept CC behind the same `baseUrl::apiKey`; for a genuinely Anthropic-native-only or Responses-native-only endpoint, the CC-shaped request is the wrong wire format.

After this change, the two `resolveClientSurface` rewrites are dropped:

- `responsesSurface.resolveClientSurface` (`src/routes/responses.ts:384`): the `upstreamSurface === "anthropic-messages" ? "chat-completions" : upstreamSurface` rewrite is removed; the hook returns `upstreamSurface` unchanged (identity) for all current enum values, so it can be removed entirely or reduced to `undefined`. **Recommendation: remove the hook from `responsesSurface`** — with no non-identity case remaining, an identity hook is dead weight and a trap for future readers. Same for `anthropicSurface.resolveClientSurface`.
- With the hooks removed, `getClient` receives `selectedModel.upstreamSurface` verbatim, selects the native transport (`MessagesClient` for `anthropic-messages`, `ResponsesClient` for `responses`), and the upstream fetch speaks the model's declared native surface.

The `resolveClientSurface` hook stays on the `Surface` interface (`src/routes/request-pipeline.ts:235`) as the seam for a future fourth surface. It is not removed from the interface — only the two v1 rewrites are dropped.

### D3. The pivot-fallback override site in `request-pipeline.ts` is unchanged and goes quiet

The override site at `src/routes/request-pipeline.ts:884-905`:

```ts
const clientSurface = surface.resolveClientSurface?.(selectedModel.upstreamSurface) ?? selectedModel.upstreamSurface;
if (clientSurface !== selectedModel.upstreamSurface) {
  log.warn({ ... }, "Cross-family pivot fallback taken: ...");
  reply.header("x-pivot-fallback", "true");
}
```

is **left verbatim**. It is the safety net for any future pair without a direct translator. Once D2 removes the two v1 rewrites, no current `upstreamSurface` value causes `clientSurface !== selectedModel.upstreamSurface`, so the `log.warn` and `x-pivot-fallback` header stop firing for the four cross-family pairs. That silence is the v2 migration marker named in D5 of the upstream-surface design. **The fallback is narrowed to dead code for the current three-surface matrix; it is not deleted.**

### D4. The `translatorsFor` entries return the composed cross-family translators

The two currently-fallback branches become native entries:

- `responsesSurface.translatorsFor("anthropic-messages")` (`src/routes/responses.ts`, the final `return` block): returns the Responses-client → Anthropic-native composed translators from D1, instead of the CC-pivot translators.
- `anthropicSurface.translatorsFor("responses")` (`src/routes/responses.ts`, the final `return` block): returns the Anthropic-client → Responses-native composed translators from D1, instead of the CC-pivot translators.

The `requestToCanonical` adapters wrap field-translation errors in `RouteError(400, ...)` consistent with the existing `anthropicSurface` `chat-completions` branch (which wraps `buildChatCompletionRequestFromAnthropic` errors). The `responseFromCanonical` and `streamFromCanonical` adapters compose the two response/stream legs.

### D5. Option threading: one `TranslationOptions` feeds both legs

The surface's `buildTranslationOptions` (`responsesSurface` only; `anthropicSurface` has none and threads `{ model }`) produces a single `TranslationOptions` (`{ temperature?, top_p?, model, tool_choice?, log? }`) that the pipeline passes to both `responseFromCanonical` and `streamFromCanonical`. The composed cross-family adapters thread that same options object to both legs:

- The Responses-side response/stream translators take `ResponseTranslationOptions` (structurally identical to `TranslationOptions`: same `temperature`, `top_p`, `model`, `tool_choice`).
- The Anthropic-side response/stream translators take `{ model? }` (and the `AnthropicStreamToChatOptions` adds `log?`) — both are subsets of `TranslationOptions`, so the same object is structurally compatible.

No option-splitting logic is introduced. The `model` field in `TranslationOptions` is the *public* model name (set by `buildTranslationOptions`), which is what both legs need for the response `model` field. The upstream `model` swap (`selectedModel.upstreamModel`) happens in `requestToCanonical` before the request legs run, as on every other branch.

### D6. The 406 streaming-fallback gate is unaffected

D6 of `upstream-surface` gates the `onStream406` hook on `parseUpstreamSurface(selectedModel.upstreamSurface) === "chat-completions"`. After this change, for an Anthropic-client → Responses-native cross-family request, `selectedModel.upstreamSurface` is `"responses"`, so the 406 gate already throws (does not fall back) — correct, because the `ResponsesClient` does not send the CC streaming `Accept` header that triggers 406. The gate is unchanged; this change does not touch it. (The `onStream406` hook remains Anthropic-surface-only and CC-upstream-only by design.)

### D7. No streaming double-buffering

The stream composition reuses `driveStreamTranslator` (`src/routes/stream-helpers.ts`) over the upstream `ReadableStream<Uint8Array>`. For the cross-family stream, the upstream is the native Anthropic/Responses SSE byte stream; the first translator consumes it via `readableStreamToAsyncIterable` and emits CC-shaped SSE frames; the second translator consumes those frames and emits the client-surface SSE frames. This is the same two-stage push/flush composition already used when a surface composes a forward + reverse translator; no intermediate `ReadableStream` round-trip is introduced (the first translator's `string[]` output feeds the second translator's `push` directly within the same async generator). The Coder MAY author the stream adapter as a single generator that drives both translators in sequence, or as two `driveStreamTranslator` calls stitched by an intermediate async iterable — both are correct; the choice is an implementation detail for the Coder, not an architectural constraint.

## Trade-offs

- **Composing through CC (D1) rather than a direct Responses↔Anthropic mapping** trades a small per-call cost (two translator passes in-process, no extra network hop) for not authoring and maintaining a parallel field mapping that would drift from the CC-mediated semantics. The in-process second pass is negligible against the network cost it removes (the v1 fallback's extra assumption that the upstream accepts CC). Acceptable.
- **Removing the two `resolveClientSurface` rewrites (D2) rather than keeping them as a config flag** is cleaner but means the pivot fallback is dead code for the current matrix. Acceptable: the fallback is the documented safety net for a future fourth surface, and the `Surface` interface retains the hook. Keeping the rewrites behind a flag would re-introduce the v1 silent-fallback risk this change removes.
- **Threading one `TranslationOptions` to both legs (D5)** means a field the Anthropic leg does not read (e.g. `tool_choice`) is silently ignored by that leg — same as today's CC↔Anthropic pivot path. Acceptable and consistent.

## Open architectural items

- **Capability spec relationship to v1 (resolved in-change).** The delta spec at `openspec/changes/cross-family-translators/specs/cross-family-translators/spec.md` adds the cross-family native-pair requirements. The v1 `upstream-surface` spec's "Deferred cross-family pair falls back to pivot without error" and "Cross-family pivot fallback is silent in v1" scenarios are superseded for the four pairs that now have direct translators; the delta spec's Relationship note calls this out and the Coder/Verifier must NOT keep the v1 fallback behavior for those four pairs. The archived `upstream-surface` capability spec is updated at archive time (when this change is archived), not in this change's implementation stages.
- **Where the composed adapters live (resolved in-change).** `src/translation/cross-family.ts` — one new module, six adapter functions (two triples). The Planner/Coder may split request/response/stream across files if preferred, but one module is the recommendation.
