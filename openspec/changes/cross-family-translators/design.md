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

After this change, the two `resolveClientSurface` instance hooks are **removed** (not reduced to identity):

- `responsesSurface.resolveClientSurface` (`src/routes/responses.ts:384`): the `upstreamSurface === "anthropic-messages" ? "chat-completions" : upstreamSurface` rewrite is removed — the instance field is deleted from `responsesSurface` entirely. An identity hook is dead weight and a trap for future readers; remove, do not reduce to identity.
- `anthropicSurface.resolveClientSurface` (`src/routes/responses.ts:456`): the `upstreamSurface === "responses" ? "chat-completions" : upstreamSurface` rewrite is removed — same, the instance field is deleted from `anthropicSurface` entirely.
- With the instance hooks gone, `getClient` receives `selectedModel.upstreamSurface` verbatim, selects the native transport (`MessagesClient` for `anthropic-messages`, `ResponsesClient` for `responses`), and the upstream fetch speaks the model's declared native surface.

**Interface/instance split (confirmed, gatekeep against this reading):** (a) the *interface* hook `Surface.resolveClientSurface?` (`src/routes/request-pipeline.ts:235`) **stays** — it is optional, the seam for a future fourth surface; (b) the two *instance* hooks on `responsesSurface`/`anthropicSurface` are **removed** (set to `undefined`); (c) the call site uses optional chaining (`surface.resolveClientSurface?.(...) ?? selectedModel.upstreamSurface` at `request-pipeline.ts:884`), so an `undefined` instance hook is safe — `clientSurface` falls back to the declared surface via `??`, the override `if` never fires. Removing the instance hooks while keeping the interface declaration is internally consistent, and it is what makes test 5.2 (stub a `Surface` *with* a non-identity `resolveClientSurface` to prove the override site still fires) possible — that stub requires the hook to remain on the *interface*, not the instances.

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

The `requestToCanonical` adapters wrap the **entire two-leg composition** in a single `try/catch` inside `requestToCanonical`, mirroring the existing v1 native pattern (the `chatCompletionsSurface` `anthropic-messages` branch at `responses.ts:512-521` and `wrapFieldErrors` in `request-parsers.ts:239-248`):

```ts
requestToCanonical: (parsed, upstreamModel) => {
  try {
    // Leg 1: surface → CC, then leg 2: CC → native upstream surface.
    const cc = buildChatCompletionRequest({ ...parsed, model: upstreamModel }, { targetUpstreamSurface, log });
    return buildAnthropicRequestFromChatCompletion(cc);
  } catch (error) {
    if (error instanceof RouteError) throw error;          // defensive: neither leg throws RouteError today
    if (error instanceof TranslatorFieldError) throw new RouteError(400, error.message, { field: error.field });
    throw new RouteError(400, error instanceof Error ? error.message : String(error));
  }
}
```

**Verified throw model (both legs):** `buildChatCompletionRequest` (leg 1, Responses→CC) throws plain `Error` and `TranslatorFieldError` (`src/translation/request.ts:82-345`); `buildAnthropicRequestFromChatCompletion` (leg 2, CC→Anthropic) throws plain `Error` (`src/translation/anthropic/request.ts:24-145`). **Neither leg throws `RouteError`**, so there is no double-wrap/re-wrap risk — the `if (error instanceof RouteError) throw error` guard is defensive (future-proof) only. The "shall not invoke the native upstream transport" guarantee holds because the throw is *inside* `requestToCanonical`, which the pipeline runs **before** `getClient`/the native transport is ever called (the throw short-circuits before `getClient` at `request-pipeline.ts` below the `requestToCanonical` call) — it is satisfied by throw-before-`getClient` ordering, not by a runtime check. The `responseFromCanonical` and `streamFromCanonical` adapters compose the two response/stream legs.

### D5. Option threading: one `TranslationOptions` feeds both legs

The surface's `buildTranslationOptions` (`responsesSurface` only; `anthropicSurface` has none and threads `{ model }`) produces a single `TranslationOptions` (`{ temperature?, top_p?, model, tool_choice?, log? }`) that the pipeline passes to both `responseFromCanonical` and `streamFromCanonical`. The composed cross-family adapters thread that same options object to both legs:

- The Responses-side response/stream translators take `ResponseTranslationOptions` (structurally identical to `TranslationOptions`: same `temperature`, `top_p`, `model`, `tool_choice`).
- The Anthropic-side response/stream translators take `{ model? }` (and the `AnthropicStreamToChatOptions` adds `log?`) — both are subsets of `TranslationOptions`, so the same object is structurally compatible.

No option-splitting logic is introduced. The `model` field in `TranslationOptions` is the *public* model name (set by `buildTranslationOptions`), which is what both legs need for the response `model` field. The upstream `model` swap (`selectedModel.upstreamModel`) happens in `requestToCanonical` before the request legs run, as on every other branch.

### D6. The 406 streaming-fallback gate is unaffected

D6 of `upstream-surface` gates the `onStream406` hook on `parseUpstreamSurface(selectedModel.upstreamSurface) === "chat-completions"`. After this change, for an Anthropic-client → Responses-native cross-family request, `selectedModel.upstreamSurface` is `"responses"`, so the 406 gate already throws (does not fall back) — correct, because the `ResponsesClient` does not send the CC streaming `Accept` header that triggers 406. The gate is unchanged; this change does not touch it. (The `onStream406` hook remains Anthropic-surface-only and CC-upstream-only by design.)

### D7. Stream adapter shape — single `driveStreamTranslator`, exactly-one `onUsage` (settled)

The stream composition drives **two translators in series**: leg 1 (upstream-native → CC) consumes the upstream `ReadableStream<Uint8Array>` via `readableStreamToAsyncIterable` and emits CC-shaped SSE frames; leg 2 (CC → client surface) consumes those frames and emits the client-surface SSE frames. No intermediate `ReadableStream` round-trip is introduced — leg 1's `string[]` output feeds leg 2's `push` directly within one async generator.

**Settled shape (Shape A — one `driveStreamTranslator`, single-fire `onUsage`):** drive leg 1 inline (call its `push`/`flush` directly, do **not** route it through `driveStreamTranslator`), and drive leg 2 through `driveStreamTranslator` with the pipeline's single `onUsage`. Leg 1's `getUsage` is never queried; leg 2's `getUsage` is the single source for `onUsage`. The adapter MUST fire `onUsage` **exactly once**.

**Why Shape A (not two `driveStreamTranslator` calls):** routing both legs through `driveStreamTranslator` (Shape B) would query both legs' `getUsage` and fire `onUsage` **twice** with the same value (double-counting). Routing only leg 2 through `driveStreamTranslator` and driving leg 1 inline fires `onUsage` exactly once.

**Verified usage-flow mechanism (both directions):** usage is *not* dropped under Shape A — leg 2 captures it through the CC chunk leg 1 emits. Leg 1 sets its `this.usage` from the upstream-native usage bytes and emits a final CC chunk *carrying* `usage` (`AnthropicStreamToChatTranslator` at `src/translation/anthropic/stream.ts:801`; `ResponsesStreamToChatTranslator` at `src/translation/stream.ts:975-984` + its emitted CC chunk). Leg 2 reads `chunk.usage` from that CC chunk into its own `this.usage` (`ChatCompletionStreamTranslator` at `src/translation/stream.ts:373`; `AnthropicMessageStreamTranslator` at `src/translation/anthropic/stream.ts:419`). Thus leg 2's `getUsage()` returns the usage that originated upstream — it is the authoritative single source, and querying only leg 2's `getUsage` (Shape A) is both single-fire and lossless. (Symmetric across both cross-family directions.) The upstream-native leg "owns" the usage in the sense that it parses the upstream bytes; leg 2 carries the same value forward; either is correct as the single source — Shape A picks leg 2 because it is the one driven through `driveStreamTranslator`.

## Trade-offs

- **Composing through CC (D1) rather than a direct Responses↔Anthropic mapping** trades a small per-call cost (two translator passes in-process, no extra network hop) for not authoring and maintaining a parallel field mapping that would drift from the CC-mediated semantics. The in-process second pass is negligible against the network cost it removes (the v1 fallback's extra assumption that the upstream accepts CC). Acceptable.
- **Removing the two `resolveClientSurface` rewrites (D2) rather than keeping them as a config flag** is cleaner but means the pivot fallback is dead code for the current matrix. Acceptable: the fallback is the documented safety net for a future fourth surface, and the `Surface` interface retains the hook. Keeping the rewrites behind a flag would re-introduce the v1 silent-fallback risk this change removes.
- **Threading one `TranslationOptions` to both legs (D5)** means a field the Anthropic leg does not read (e.g. `tool_choice`) is silently ignored by that leg — same as today's CC↔Anthropic pivot path. Acceptable and consistent.

## Open architectural items

- **Capability spec relationship to v1 (resolved in-change).** The delta spec at `openspec/changes/cross-family-translators/specs/cross-family-translators/spec.md` adds the cross-family native-pair requirements. The v1 `upstream-surface` spec's "Deferred cross-family pair falls back to pivot without error" and "Cross-family pivot fallback is silent in v1" scenarios are superseded for the four pairs that now have direct translators; the delta spec's Relationship note calls this out and the Coder/Verifier must NOT keep the v1 fallback behavior for those four pairs. The archived `upstream-surface` capability spec is updated at archive time (when this change is archived), not in this change's implementation stages.
- **Where the composed adapters live (resolved in-change).** `src/translation/cross-family.ts` — one new module, six adapter functions (two triples). The Planner/Coder may split request/response/stream across files if preferred, but one module is the recommendation.
