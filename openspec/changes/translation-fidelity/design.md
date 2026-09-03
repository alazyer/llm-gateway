# Design — translation-fidelity

This document records the per-field resolution decisions (map-through / reject-400 / log-drop) for each of the seven silent-data-loss gaps, their rationale, the `TranslationOptions` threading mechanism for `tool_choice`, the `finish_reason` enumeration mapping table, and the `thinking`-block handling strategy.

## Guiding principle

A field accepted by the parser must produce one of three outcomes, never silence:
- **Map through** — the field has a faithful target-surface equivalent; wire it.
- **Reject with 400** — the field has no target-surface equivalent and silently dropping it is unsafe (the client's intent is behavioral and loss would mislead). Surface a clear error.
- **Log + drop** — the field has no target-surface equivalent, but dropping it is semantically safe (no behavioral effect on the target). The drop is intentional and must be observable via `log.warn`.

"Target surface" here means the surface the request is actually dispatched on, which depends on the model's `upstreamSurface` and the client surface. The Responses-native **diagonal** (Responses client → Responses-native upstream) already passes fields through untouched via the passthrough translator — those paths are *not* in scope. The gaps are on the **cross-surface pivot path** (Responses client → Chat-Completions-native upstream, and the reverse-translator output paths).

## The pivot-equivalent test

The decisive question for each Responses-only field (`reasoning`, `include`, `store`) is: **does `ChatCompletionRequest` (`src/contracts.ts`) carry this concept?** It does not — none of `reasoning`, `include`, or `store` exists on `ChatCompletionRequest`. Therefore none can be "mapped through" the Chat Completions pivot to a Chat-Completions-native upstream; the pivot simply has nowhere to put them. The resolution must then be reject-400 or log-drop, decided by whether silent loss is safe.

## Per-field decisions

### Gap 1 — `reasoning` (effort): reject with 400 on the cross-surface pivot path

- **Decision:** reject. When a `/responses` request carries `reasoning` and is destined for a Chat-Completions-native upstream (the pivot path), the gateway SHALL return HTTP 400 before upstream dispatch.
- **Rationale:** `reasoning.effort` is a behavioral hint (`minimal`/`low`/`medium`/`high`) that changes how a reasoning model spends compute. A client sending it expects an effect. The Chat Completions pivot has no field for it (`ChatCompletionRequest` lacks `reasoning`), so mapping through is impossible; silently dropping it would let the client believe a low-effort response was requested while the upstream receives no hint. That is unsafe silent loss — surface it.
- **Error shape:** `{ "error": { "message": "reasoning is not supported on the chat-completions pivot path.", "field": "reasoning" } }`, HTTP 400. Reuse the surface's existing error renderer so the body matches the Responses error envelope convention.
- **Scope boundary:** on the Responses-native diagonal (Responses client → Responses-native upstream), `reasoning` already flows through the passthrough translator untouched — no rejection there. The rejection fires only when the target upstream surface is `chat-completions`.
- **Why not log+drop:** the `upstream-surface` change's §9 observability precedent applies to *fallbacks that still produce a valid response*. Here the request *cannot* honor the client's intent on the pivot path; a 400 is the honest signal, not a warning.

### Gap 2 — `include`: reject with 400 on the cross-surface pivot path

- **Decision:** reject. Same path condition as `reasoning`.
- **Rationale:** `include` is a Responses-API server-side directive (e.g. `["file_search_call.results"]`, `["code_interpreter_call.outputs"]`) requesting extra output artifacts. It has no Chat Completions equivalent and no effect on a Chat-Completions-native upstream. A client sending it expects those artifacts in the response; silently dropping it returns a response that *looks* complete but is missing the requested inclusions. Unsafe — surface it.
- **Error shape:** `{ "error": { "message": "include is not supported on the chat-completions pivot path.", "field": "include" } }`, HTTP 400.
- **Scope boundary:** Responses-native diagonal passthrough is untouched.

### Gap 3 — `store`: log + drop (observable)

- **Decision:** log + drop. When a `/responses` request carries `store` and is destined for a Chat-Completions-native upstream, the gateway SHALL drop the field and emit a `log.warn`.
- **Rationale:** `store` controls server-side response persistence in the Responses API. On a Chat-Completions-native upstream it has no behavioral effect — the upstream does not persist responses regardless. Dropping it does not mislead the client about the *content* of the response (unlike `include`), only about a side effect the pivot cannot provide. Silent loss of a side-effect-only field is safe *enough* that a 400 would be over-aggressive, but the drop must be observable so operators can see clients depending on it. This matches the §9 observability discipline from improvement #3.
- **Log shape:** `log.warn({ field: "store", value: <boolean>, upstreamSurface: "chat-completions" }, "responses field has no pivot equivalent; dropping")` — log the field name, its boolean value (a primitive, not raw payload), and the target surface. This mirrors the unknown-field observability requirement that logs "names and count only" in spirit, while admitting the boolean value because `store` is a single primitive, not an arbitrary blob.
- **Scope boundary:** Responses-native diagonal passthrough is untouched.

### Gap 4 — `finish_reason` enumeration: map through

- **Decision:** map through. The Responses-direction translators SHALL derive finish status from the actual upstream `finish_reason` via an explicit enumeration table, not hardcode `"stop"`/`"tool_calls"`.
- **Rationale:** the current code (`src/translation/response.ts`) hardcodes the finish reason on both the forward and reverse Responses paths, discarding `length`, `content_filter`, and `stop_sequence`. The Anthropic direction already does this correctly (`mapFinishReason`/`mapAnthropicStopReasonToChat` in `src/translation/anthropic/response.ts`); the Responses direction is the gap.
- **Mapping table (CC → Responses):**

  | CC `finish_reason` | Responses `status` (output) | Notes |
  |---|---|---|
  | `stop` | `completed` | normal completion |
  | `length` | `incomplete` | token/max-output limit hit |
  | `tool_calls` | `completed` | tool calls present; status is completed, the tool_calls are in `output[]` |
  | `content_filter` | `incomplete` | filtered |
  | `stop_sequence` | `incomplete` | a stop sequence matched (CC reports this as `stop` in practice, but if surfaced, map to incomplete) |
  | `null` / unknown | `completed` | preserve prior default for forward-compat |

- **Mapping table (Responses → CC):**

  | Responses `status` | CC `finish_reason` | Notes |
  |---|---|---|
  | `completed` | `stop` (or `tool_calls` if tool calls present) | reverse of above |
  | `incomplete` | `length` | best single CC equivalent for not-completed |
  | `failed` | `stop` | error envelope is not representable in a CC body; the error path handles failures separately |
  | `in_progress` | `stop` | should not occur on a final response; defensive default |

- **Forward-vs-reverse asymmetry:** the forward Responses output (`translateChatCompletionResponse`) currently does not emit a `finish_reason`-equivalent field at all — it builds `ResponsesStyleResponse` with a `status` of `"completed"` always. The fix sets `status` from the mapped finish reason. The reverse (`translateResponsesResponseToChatCompletion`) currently hardcodes `tool_calls`/`stop`; the fix maps the Responses `status` back.
- **Existing Anthropic tables (unchanged, for completeness):** CC→Anthropic (`stop`→`end_turn`, `length`→`max_tokens`, `tool_calls`→`tool_use`, `content_filter`→`refusal`, default→`end_turn`) and Anthropic→CC (`end_turn`→`stop`, `max_tokens`→`length`, `tool_use`→`tool_calls`, `refusal`→`content_filter`, `stop_sequence`→`stop`, `pause_turn`→`stop`). These already exist and are correct; this change does not alter them — it brings the Responses direction up to the same standard.

### Gap 5 — `tool_choice` threading via `TranslationOptions`: map through

- **Decision:** map through. The Responses output builder SHALL thread the client's actual `tool_choice` through `TranslationOptions` instead of hardcoding `"auto"`/`"none"`.
- **Rationale:** `translateChatCompletionResponse` sets `tool_choice: hasToolCalls ? "auto" : "none"`, which (a) lies to a client that sent `tool_choice: "required"` (the response says `auto`), and (b) cannot represent a named-function tool choice. The client's `tool_choice` is known at request time and must be carried through to the response.
- **Mechanism — `TranslationOptions` threading:**
  - Extend `ResponseTranslationOptions` (`src/translation/response.ts`) with an optional `tool_choice?: ResponsesToolChoice` (the *client's* requested tool choice, captured at request-parse time).
  - The request pipeline SHALL populate `options.tool_choice` from the parsed `ResponseRequest.tool_choice` when invoking the response translator.
  - The response translator SHALL emit `translated.tool_choice` from `options.tool_choice` when present, falling back to the current `hasToolCalls ? "auto" : "none"` only when the option is absent (preserving behavior for callers that do not thread it).
  - This keeps the translator a pure function of its inputs (no ambient request context) and matches the existing `model`/`temperature`/`top_p` options-threading pattern already on `ResponseTranslationOptions`.
- **Scope boundary:** this threads the *client's requested* tool choice into the response for fidelity. It does not change how `tool_choice` is translated on the *request* path (already handled by `normalizeToolChoice` in `src/translation/request.ts`).

### Gap 6 — Anthropic `thinking` blocks in stream translation: log + drop (observable)

- **Decision:** log + drop. The Anthropic→CC stream translator SHALL emit a `log.warn` (once per stream) when a `thinking` delta is encountered, then skip it (as today).
- **Rationale:** `thinking` (reasoning) deltas have no Chat Completions representation — CC stream chunks carry `delta.content` and `delta.tool_calls` only. Dropping `thinking` is semantically necessary on the Anthropic→CC path. But the current code (`src/translation/anthropic/stream.ts`, `content_block_delta` handler) silently skips non-`text_delta`/`input_json_delta` deltas with a comment and no log, so a client receiving a thin response from a thinking-capable model has no way to know reasoning was elided. Make it observable.
- **Log shape:** `log.warn({ deltaType: "thinking", blockIndex }, "anthropic thinking delta has no chat-completions equivalent; dropping")`, emitted at most once per translator instance (guard with a `thinkingDroppedLogged` boolean) to avoid log flooding on multi-delta thinking streams.
- **Detection:** in `handleEvent`, the `content_block_delta` case currently falls through with `return []` for unknown delta types. The fix adds an explicit `thinking` (and `thinking_delta`/`signature_delta`) branch that logs once and returns `[]`.
- **Non-goal:** passing `thinking` content through to a Responses client surface. The Responses API has a `reasoning` output item shape, but wiring Anthropic→Responses thinking translation is a larger cross-family feature and is deferred. v1 only makes the CC-path drop observable.
- **Forward direction (CC→Anthropic stream):** the CC stream never carries thinking, so there is nothing to drop there; no change.

### Gap 7 — CC remote (`https://`) image URLs to Anthropic: map through (URL passthrough)

- **Decision:** map through. The Anthropic reverse translator SHALL accept `https://`/`http://` image URLs by emitting an Anthropic `url` image source.
- **Rationale:** `dataUrlToAnthropicImageSource` (`src/translation/anthropic/request.ts`) only accepts `data:` URLs and throws on anything else, so a valid CC remote image URL (the common case for OpenAI-compatible clients) targeting an Anthropic-native upstream gets a 400. Anthropic's Messages API supports a `url` image source (`{ type: "url", url }`) for remote images; the gateway should emit that rather than reject.
- **Mechanism:**
  - Extend `AnthropicImageSource` (`src/contracts.ts`) to a discriminated union permitting `{ type: "url"; url: string }` in addition to the existing `{ type: "base64"; media_type; data }`.
  - In `chatContentPartToAnthropicBlocks`, detect the URL scheme: `data:` → existing base64 path; `http:`/`https:` → emit `{ type: "image", source: { type: "url", url } }`. Validate the URL is well-formed (reject clearly malformed non-URL strings with 400, distinct from the "unsupported scheme" error).
  - The forward direction (Anthropic→CC, `imageBlockToChatPart`) already builds a `data:` URL from a base64 source; a `url` source maps to a CC `image_url` part carrying the same URL (round-trips).
- **Scope boundary:** this is the CC→Anthropic reverse path only. The Responses→CC image path (which already accepts remote URLs in `normalizeImageContentPart`) is unaffected.
- **Security note:** remote-URL passthrough means the upstream model provider fetches the image, not the gateway — the gateway does not dereference the URL. This matches how OpenAI-compatible clients already pass remote URLs to Chat-Completions-native models. No SSRF surface is added at the gateway.

## Capability spec decision: new `translation-fidelity` capability

**Decision:** create a **new** capability spec `translation-fidelity` under `openspec/specs/`, with the change-local delta at `openspec/changes/translation-fidelity/specs/translation-fidelity/spec.md`, rather than only adding Modified-Capabilities sections to the two existing bridge specs.

**Rationale:**
- The seven gaps span **both** translation bridges (`responses-chatcompletions-translation-bridge` and `anthropic-chatcompletions-translation-bridge`) and introduce a **new, coherent cross-cutting behavior** — the map-through / reject-400 / log-drop discipline applied uniformly to silent data loss. That discipline is not a property of either bridge in isolation; it is a fidelity contract that governs how *every* translation direction treats fields with no target equivalent.
- OpenSpec best practice prefers a new capability spec for a coherent new behavior, with Modified-Capabilities sections for the bridges it touches. The change therefore **both** creates `translation-fidelity` (the new discipline) **and** records Modified-Capabilities deltas on the two existing bridge specs, so the bridge specs' archives later reflect the behavioral extension.
- Keeping it as one capability (rather than splitting across the two bridges) keeps the per-field resolution table in one normative place and prevents the seven requirements from being scattered across two specs where the shared "no pivot equivalent" test would be duplicated.

## Risks and edge cases

- **Reject-400 is a behavior change for existing clients.** Clients that today send `reasoning`/`include` to a Chat-Completions-native model get a silent 200; after this change they get a 400. This is the intended honesty gain, but is a breaking change for any such client. **Mitigation:** the rejection fires only on the cross-surface pivot path; clients targeting Responses-native models (the diagonal) are unaffected. The completion comment and `tasks.md` SHALL flag this for the Orchestrator/Planner to communicate in release notes.
- **`tool_choice` threading requires the pipeline to pass the option.** If a caller invokes the response translator without threading `options.tool_choice`, the fallback (`auto`/`none`) preserves today's behavior — so the change is safe to land incrementally, but full fidelity requires every call site to thread it. `tasks.md` enumerates the call sites.
- **`finish_reason` enumeration unknown values.** CC upstreams may emit novel `finish_reason` strings. The mapping tables default unknown values to `completed`/`stop` (forward-compat) rather than throwing, so a new upstream finish reason degrades gracefully rather than 500ing.
- **Remote-image-URL validation.** The `url` source path must validate the URL is well-formed to avoid pushing garbage upstream. Malformed strings get a 400; valid `http(s)` URLs pass through.
- **`thinking` log flooding.** A thinking stream emits many `thinking_delta` events; the once-per-stream log guard is mandatory to avoid log volume regressions.
- **`store` boolean in logs.** Logging the `store` boolean is a deliberate exception to the "names and count only" unknown-field rule, justified because `store` is a single primitive with no sensitive payload. If the team prefers strict consistency, the value can be omitted — flagged as an `open_question`.
