## Why

The gateway's core purpose is to translate between three inference surfaces — Responses (`/v1/responses`), Chat Completions (`/v1/chat/completions`), and Anthropic Messages (`/v1/messages`) — pivoting through Chat Completions. A translation gateway that silently drops fields is dangerous: a client sets a field expecting an effect and gets nothing back, with no error, no warning, and no log. The request appears to succeed while its semantics were partially discarded. This is worse than a 400, because the client has no signal to retry, adjust, or escalate.

The COM-518 audit identified seven silent-data-loss sites where a request/response field is accepted by the parser (the type permits it) but never mapped through, or mapped to a lossy default, with no client-visible signal:

1. **`reasoning` (effort)** on `/responses` requests — defined on `ResponseRequest` (`src/contracts.ts`) but never mapped by `buildChatCompletionRequest` (`src/translation/request.ts`). A reasoning-capable model receiving the translated Chat Completions request loses its effort hint.
2. **`include`** on `/responses` requests — defined but never passed through.
3. **`store`** on `/responses` requests — defined but never mapped.
4. **`finish_reason` lossy (Responses output)** — `translateResponsesResponseToChatCompletion` (`src/translation/response.ts`) hardcodes `"tool_calls"`/`"stop"`, discarding `length`/`content_filter`/`stop_sequence` from the actual upstream `finish_reason`; the forward Responses-output builder never carries finish_reason at all.
5. **`tool_choice` hardcoded in Responses output** — `translateChatCompletionResponse` (`src/translation/response.ts`) sets `tool_choice` to `"auto"`/`"none"`, ignoring the client's actual `tool_choice`.
6. **Anthropic `thinking` blocks silently dropped in stream translation** — `AnthropicStreamToChatTranslator` (`src/translation/anthropic/stream.ts`) skips non-`text_delta`/`input_json_delta` deltas (e.g. `thinking`) with no signal.
7. **CC remote (`https://`) image URLs rejected by the Anthropic translator** — `dataUrlToAnthropicImageSource` (`src/translation/anthropic/request.ts`) only accepts `data:` URLs; a valid CC remote image URL to an Anthropic-native model gets a 400.

The "why" of this change is that each of these is a contract violation the client cannot detect. The "what" assigns each gap one of three resolutions — **map through**, **reject with 400**, or **log + drop** — chosen per field by whether the target surface has a faithful equivalent and whether silent loss is safe.

## What Changes

- **`reasoning` (effort) — per target surface: reject 400 on Chat-Completions, log+drop on Anthropic-Messages.** `reasoning` has no Chat Completions equivalent on `ChatCompletionRequest`; mapping it through the pivot to a Chat-Completions-native upstream would silently discard the client's effort intent, so the gateway SHALL reject a `/responses` request carrying `reasoning` that targets a Chat-Completions-native upstream with HTTP 400. On an Anthropic-Messages-native target an equivalent *does* exist (the `thinking` budget), so the gateway SHALL log+drop rather than 400 — mapping `effort` (a 4-level enum) to `budget_tokens` (a token count) is a lossy per-model heuristic deferred to v2. The reject-400 applies only where no equivalent exists on either side. (On the Responses-native diagonal passthrough the field already flows untouched and is not in scope.)
- **`include` — reject 400 on Chat-Completions, log+drop on Anthropic-Messages.** `include` is a Responses-API server-side concern (e.g. `include: ["file_search_call.results"]`) with no Chat Completions *or* Anthropic equivalent; silently dropping it would let a client believe extra output artifacts were requested. The gateway SHALL reject with HTTP 400 on the Chat-Completions target; on the Anthropic-Messages target it SHALL log+drop (the artifact-inclusion semantics are foreign to Anthropic Messages and have no behavioral effect there).
- **`store` — log + drop (observable) on both cross-surface targets.** `store` controls server-side response persistence in the Responses API; it has no Chat Completions or Anthropic equivalent and no behavioral effect on a non-Responses-native upstream. Dropping it is safe, but the gateway SHALL emit a `log.warn` so the drop is observable (analogous to the §9 cross-family pivot-fallback observability from improvement #3, COM-520/COM-521), rather than silent.
- **`finish_reason` enumeration — map through.** The Responses-direction translators SHALL map the upstream `finish_reason` through an explicit enumeration table (CC → Responses status, Responses → CC) instead of hardcoding `"stop"`/`"tool_calls"`. The forward Responses output SHALL carry a `status` derived from the mapped finish reason; the reverse SHALL map the Responses status back to a CC `finish_reason`.
- **`tool_choice` threading — map through via `TranslationOptions`.** The Responses output builders SHALL thread the client's actual `tool_choice` through a `TranslationOptions` field instead of hardcoding `"auto"`/`"none"`, so a client that requested `"required"` or a named function sees it reflected.
- **Anthropic `thinking` blocks — log + drop (observable).** `thinking` deltas have no Chat Completions representation. The gateway SHALL emit a `log.warn` (once per stream) when a `thinking` delta is encountered on the Anthropic→CC stream path, rather than silently skipping. (Pass-through of thinking content to a Responses client is a non-goal for v1.)
- **CC remote image URLs to Anthropic — map through (URL passthrough).** The Anthropic reverse translator SHALL accept `https://` (and `http://`) image URLs by emitting an Anthropic `url` image source (`{ type: "url", url }`) instead of rejecting every non-`data:` URL with a 400, so a valid CC remote image reaches an Anthropic-native model.

## Capabilities

### New Capabilities
- `translation-fidelity`: closes the seven silent-data-loss sites across the translation pivot by defining, per field, whether it is mapped through, rejected with 400, or logged-and-dropped. The change-local delta spec at `openspec/changes/translation-fidelity/specs/translation-fidelity/spec.md` defines ADDED requirements with testable scenarios covering each of the seven gaps, the `finish_reason` enumeration mapping table, the `TranslationOptions` `tool_choice` threading mechanism, and the observable log+drop discipline for `store` and `thinking`.

### Modified Capabilities
- `responses-chatcompletions-translation-bridge`: the Responses↔Chat Completions translators (`src/translation/request.ts`, `src/translation/response.ts`) gain `reasoning`/`include`/`store` handling, `finish_reason` enumeration mapping, and `tool_choice` threading via `TranslationOptions`. The bridge's existing unknown-field policy (`unknown_field_mode`) is unchanged — the new rejections are for *known* fields that have no pivot equivalent, not unknown fields. **Rule (legibility):** known fields that have no pivot equivalent are rejected (or logged-and-dropped) per this spec *regardless of `unknown_field_mode`*; `unknown_field_mode` governs only fields the parser does not recognize. So in `warn` mode an unrecognized field is logged and dropped while the request proceeds, whereas a recognized field with no target-surface equivalent (`reasoning`, `include`) is handled by this spec — the two policies do not overlap.
- `anthropic-chatcompletions-translation-bridge`: the Anthropic↔Chat Completions translators (`src/translation/anthropic/request.ts`, `src/translation/anthropic/stream.ts`) gain remote-image-URL passthrough and observable `thinking`-block handling.

## Implementation Status

**All seven gaps are implemented** (commit `916aece`, merged into `develop` via `f02a45f`). The artifacts in this change directory are the authoritative spec for the implemented behavior — they describe the contract the code now upholds, not future work.

Codebase verification (2026-09-10) confirms each gap is resolved:

| Gap | Code Location | Verified |
|---|---|---|
| 1. `reasoning` reject/log+drop | `src/translation/request.ts:449-461` — `TranslatorFieldError` (400) on CC target; `log.warn` on Anthropic target | ✅ |
| 2. `include` reject/log+drop | `src/translation/request.ts:464-475` — same per-target split | ✅ |
| 3. `store` log+drop | `src/translation/request.ts:478-483` — `log.warn` on both cross-surface targets | ✅ |
| 4. `finish_reason` enumeration | `src/translation/finish-reasons.ts:26-71` — `mapChatFinishReasonToResponsesStatus` / `mapResponsesStatusToChatFinishReason`; applied in `src/translation/response.ts:261-267` (forward) and `:362-365` (reverse) | ✅ |
| 5. `tool_choice` threading | `src/translation/response.ts:19,66,278` — `ResponseTranslationOptions.tool_choice?: ResponsesToolChoice`; emitted via `options.tool_choice ?? (hasToolCalls ? "auto" : "none")`; threaded at `src/routes/request-parsers.ts:262-264` via `buildTranslationOptions` | ✅ |
| 6. `thinking` observable drop | `src/translation/anthropic/stream.ts:715-733` — explicit `thinking`/`thinking_delta`/`signature_delta` branch with once-per-stream `thinkingDroppedLogged` guard (`:553`) | ✅ |
| 7. Remote image URL passthrough | `src/translation/anthropic/request.ts:705-737` — `chatContentPartToAnthropicBlocks` detects `data:`/`http(s):` scheme; `http(s)` → `{ type: "url", url }`; `src/contracts.ts:216-218` — `AnthropicImageSource` union includes `{ type: "url"; url: string }` | ✅ |

Supporting type changes:
- `ResponsesStyleResponse.tool_choice` widened from `string` to `ResponsesToolChoice` (`src/translation/response.ts:66`)
- `ResponsesStyleResponse.status` includes `"incomplete"` (`src/translation/response.ts:62`)
- `AnthropicImageSource` is a discriminated union with `base64` + `url` variants (`src/contracts.ts:216-218`)
- `ChatCompletionRequestOptions` carries `targetUpstreamSurface` and `log` (`src/translation/request.ts:55-60`)
- `TranslatorFieldError` thrown by the translator, caught by `wrapFieldErrors` → `RouteError(400)` at the route layer (`src/routes/request-parsers.ts:228-237`)

## Impact

- **`src/translation/request.ts`** (`buildChatCompletionRequest` at `:429`): `reasoning`/`include`/`store` detection with per-target-surface resolution via `ChatCompletionRequestOptions` (`targetUpstreamSurface`, `log`). `TranslatorFieldError` thrown for 400 cases; `log.warn` for drop cases.
- **`src/translation/response.ts`** (`translateChatCompletionResponse` at `:217`, `translateResponsesResponseToChatCompletion` at `:315`): `finish_reason` enumeration via `src/translation/finish-reasons.ts`; `tool_choice` threaded through `ResponseTranslationOptions` (`:19`).
- **`src/translation/finish-reasons.ts`** (new module, `:1-71`): `mapChatFinishReasonToResponsesStatus` and `mapResponsesStatusToChatFinishReason` — leaf utility with no dependencies.
- **`src/translation/anthropic/request.ts`** (`dataUrlToAnthropicImageSource` at `:690`, `chatContentPartToAnthropicBlocks` at `:705`, `imageBlockToChatPart` at `:287`): `http(s)` image URLs emit `{ type: "url", url }`; `url` source round-trips to CC `image_url`.
- **`src/translation/anthropic/stream.ts`** (`AnthropicStreamToChatTranslator.handleEvent`, `content_block_delta` case at `:684`): `thinking` deltas log-once and drop via `thinkingDroppedLogged` guard (`:553`).
- **`src/contracts.ts`**: `AnthropicImageSource` union includes `{ type: "url"; url: string }` (`:216-218`); `ResponsesToolChoice` type at `:75-79`.
- **`src/routes/responses.ts`**: `translatorsFor` closures pass `{ targetUpstreamSurface, log }` to `buildChatCompletionRequest` (`:298`, `:317`); `wrapFieldErrors` wraps translator throws → `RouteError(400)`.
- **`src/routes/request-parsers.ts`**: `buildTranslationOptions` (`:239-267`) threads `tool_choice` from the parsed request into `ResponseTranslationOptions`.
- **Backward compatibility**: the 400 rejections for `reasoning`/`include` only fire on the cross-surface pivot path (Responses client → Chat-Completions-native upstream). The Responses-native diagonal (passthrough) is untouched. Existing deployments with `upstreamSurface: "chat-completions"` (the default) that do not send `reasoning`/`include` see no behavior change.
- **Non-goals**: pass-through of Anthropic `thinking` content to the Responses surface (deferred — v1 only makes the drop observable); a direct Responses↔Anthropic cross-family translator (covered by the silent pivot fallback from improvement #3); changing the existing `unknown_field_mode` policy (that governs *unknown* fields; this change governs *known* fields with no pivot equivalent).
