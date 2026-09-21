## Why

The `upstream-surface` capability shipped the diagonal (passthrough) and the two Chat-Completions-native cross-surface pairs (CC↔Responses, CC↔Anthropic) but explicitly **deferred** the four cross-family pairs where neither side is Chat Completions — Responses-client ↔ Anthropic-native-upstream, and Anthropic-client ↔ Responses-native-upstream (bidirectional). That deferral is recorded as a v2 Non-goal in `openspec/changes/upstream-surface/proposal.md` and as decision D5 in its `design.md`.

Today those pairs fall back **silently through the Chat-Completions pivot**: the surface's `resolveClientSurface` hook rewrites the model's declared `upstreamSurface` to `"chat-completions"` (`responsesSurface` at `src/routes/responses.ts:384` for `anthropic-messages`; `anthropicSurface` at `src/routes/responses.ts` for `responses`), so `getClient` selects a `ChatCompletionsClient` paired with the CC pivot translators. The pivot-fallback override site in `src/routes/request-pipeline.ts:884` then logs a `Cross-family pivot fallback taken` warning and sets `reply.header("x-pivot-fallback", "true")`.

That fallback has a real cost beyond the warning:

- **The upstream call does not honor the model's declared native surface.** A model declared `anthropic-messages`-native receives a Chat-Completions-shaped request on the fallback path. The fallback only "works" when the upstream provider happens to also accept the CC wire shape behind that `baseUrl::apiKey` — a silent, unverified assumption. A genuinely Anthropic-native-only endpoint receives a request in the wrong wire format.
- **A double-translation hop.** Request: Responses → CC → (CC upstream); Response: (CC upstream) → Responses. A direct Responses↔Anthropic translator pair keeps the upstream on the model's native surface (one upstream call, native shape) and performs the field mapping through a single composed translator — lower latency, no pivot-shape loss.
- **The `x-pivot-fallback` header never goes quiet** for those pairs, so operators cannot tell when the v2 migration lands. D5 names the header going quiet as the v2 migration marker; this change is the one that silences it for the four cross-family pairs.

## What Changes

- **Two direct cross-family translator pairs, composed through CC as an internal intermediate.** The Responses↔Anthropic pairs reuse the existing CC↔Responses and CC↔Anthropic translators already in `src/translation/` and `src/translation/anthropic/`, composed so that CC is an *internal* step only — the upstream transport speaks the model's native surface, not CC. Specifically:
  - Responses-client → Anthropic-native-upstream: request `Responses → CC → Anthropic`; upstream `MessagesClient`; response `Anthropic → CC → Responses`; stream `Anthropic → CC → Responses`.
  - Anthropic-client → Responses-native-upstream: request `Anthropic → CC → Responses`; upstream `ResponsesClient`; response `Responses → CC → Anthropic`; stream `Responses → CC → Anthropic`.
- **Wire the two pairs as native entries on `translatorsFor`.** The `anthropic-messages` branch of `responsesSurface.translatorsFor` and the `responses` branch of `anthropicSurface.translatorsFor` return the composed cross-family translators instead of the CC-pivot fallback translators.
- **Narrow `resolveClientSurface` for the four cross-family cells.** **Remove** the `responsesSurface` instance hook (the `anthropic-messages` rewrite) and the `anthropicSurface` instance hook (the `responses` rewrite) — remove, not reduce to identity — so `getClient` selects the model's real native transport (`MessagesClient` / `ResponsesClient`). The optional `Surface.resolveClientSurface?` **interface** hook stays (the seam for a future fourth surface); the call site's optional chaining keeps an `undefined` instance hook safe. The pivot-fallback override site + `log.warn` + `x-pivot-fallback` header in `request-pipeline.ts` **remains unchanged for any pair without a direct translator** — it is narrowed, not removed wholesale. After this change no `upstreamSurface` value triggers the override from the two non-CC surfaces, so the fallback path is dead code until a fourth surface is introduced; the fallback is preserved as the safety net for that future case (and is proven still-reachable by a test that stubs a `Surface` with a non-identity hook).
- **No new translation modules.** The pairs compose existing, already-tested translators (`buildChatCompletionRequest`, `buildResponsesRequestFromChatCompletion`, `buildChatCompletionRequestFromAnthropic`, `buildAnthropicRequestFromChatCompletion`, and the four response/stream translators). The composition is authored as a thin adapter in `src/translation/` (one module) so the `responses.ts` surface entries stay declarative.
- **The `x-pivot-fallback` header and `log.warn` go quiet for the four cross-family pairs** — the intended v2 migration marker (D5). Documented in the design.

## Capabilities

### New Capabilities
- `cross-family-translators`: direct Responses↔Anthropic translator pairs (composed through CC as an internal intermediate) wired as native entries on the `translatorsFor` dispatch table for the four cross-family cells, with the `resolveClientSurface` pivot fallback narrowed to those cells. The change-local delta spec at `openspec/changes/cross-family-translators/specs/cross-family-translators/spec.md` defines the ADDED requirements with testable scenarios.

### Modified Capabilities
- `upstream-surface`: the four cross-family cells of the translation matrix move from "silent/observable pivot fallback" to "direct native translator." The `translatorsFor` dispatch and `resolveClientSurface` hook are narrowed. This is a behavior refinement on the shipped v1 capability; it does **not** re-litigate the v1 pivot contract (the diagonal, the CC-native pairs, and the pivot-fallback safety net for unknown future pairs are unchanged).

## Impact

- **`src/translation/`** (new: `cross-family.ts`): the composed Responses↔Anthropic request/response/stream translator adapters composing the existing CC↔Responses and CC↔Anthropic translators through CC. No changes to the existing translator modules themselves.
- **`src/routes/responses.ts`**: the `anthropic-messages` branch of `responsesSurface.translatorsFor` and the `responses` branch of `anthropicSurface.translatorsFor` return the composed cross-family translators; the two `resolveClientSurface` rewrites are dropped (the hook + its body shrink to identity, or are removed if no non-identity case remains).
- **`src/routes/request-pipeline.ts`**: no logic change. The `resolveClientSurface` override site (the `clientSurface !== selectedModel.upstreamSurface` block that emits the `log.warn` + `x-pivot-fallback` header) stays verbatim — it simply no longer fires for the four cross-family pairs once their `resolveClientSurface` returns identity. The fallback remains as the safety net for any future pair without a direct translator.
- **Tests**: new `tests/cross-family-translators.test.ts` (or extension of `tests/cross-surface-translation.test.ts`) asserting (a) field-level parity for the four cross-family pairs through the direct translator, (b) the `x-pivot-fallback` header and `log.warn` are absent on those pairs (the v2 migration marker), and (c) the native transport selected is the model's declared surface (`MessagesClient` / `ResponsesClient`), not `ChatCompletionsClient`.
- **Backward compatibility**: every model's `upstreamSurface` still defaults to `"chat-completions"`, so no model triggers a cross-family pair unless explicitly configured `responses` or `anthropic-messages` and paired with the opposite client surface. Existing CC-defaulted models are untouched. The CC-native pairs and the diagonal are unchanged.

## Non-goals

- **A neutral intermediate representation.** CC stays the internal pivot for the cross-family composition; this change does not introduce a new IR. D1 of the upstream-surface design (CC is the pivot, not a generic IR) is not re-litigated.
- **Removing the pivot-fallback safety net wholesale.** The `resolveClientSurface` hook, the override site, the `log.warn`, and the `x-pivot-fallback` header all remain for any pair without a direct translator (a future fourth surface). Only the four cross-family cells are narrowed.
- **Re-translating the v1 pivot contract.** The 13 scenarios in `openspec/changes/upstream-surface/specs/upstream-surface/spec.md` are not re-litigated; this change adds the cross-family native pairs on top, and the v1 "deferred cross-family pair falls back to pivot" scenarios are superseded for the four pairs that now have direct translators (called out in the delta spec's relationship-to-v1 note).
- **Stream-thinning or fidelity changes to the composed translators.** The pairs reuse the existing translator implementations verbatim; their fidelity characteristics are inherited, not improved.
- **New client surfaces or new `upstreamSurface` enum values.** The three-surface matrix is unchanged.
