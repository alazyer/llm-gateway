# Tasks — translation-fidelity

Ordered implementation tasks for Stage 2/3. Each task cites the requirement it satisfies (see `specs/translation-fidelity/spec.md`) and the target file(s). The Architect owns the spec and task breakdown only; implementation and verification are Stage 2/3.

## Stage 2 — Planning
- [ ] 0. Planner produces the implementation plan from these tasks (Stage 2). Not an implementation task.

## Stage 3 — Implementation

### A. Responses request fields with no pivot equivalent (gaps 1–3)

- [ ] 1. Thread the target upstream surface into the Responses→CC request translator. **Requirement:** `Responses request fields with no target-surface equivalent SHALL be rejected or dropped per target surface, not silently lost`. **Files:** `src/translation/request.ts` (`buildChatCompletionRequest`), and the call site that invokes it (request pipeline). Add an options parameter (`targetUpstreamSurface: UpstreamSurface`, one of the three values) so the translator knows which target surface the request is bound for. **Note:** the per-target rejection/drop decisions in tasks 2–4 depend on this; land the threading first.
- [ ] 2. Reject `reasoning` on the Chat-Completions target; log+drop on the Anthropic-Messages target. **Requirement:** same as 1 (reasoning row of the per-target table). **Files:** `src/translation/request.ts`. When `targetUpstreamSurface === "chat-completions"` and `request.reasoning` is present, throw a typed error the pipeline renders as HTTP 400 with the `reasoning` field name. When `targetUpstreamSurface === "anthropic-messages"`, log+drop (NOT 400 — the `thinking` budget equivalent exists; mapping deferred to v2) with a deferral note. Confirm the Responses-native diagonal (`responses`) is unaffected (no rejection/drop).
- [ ] 3. Reject `include` on the Chat-Completions target; log+drop on the Anthropic-Messages target. **Requirement:** same as 1 (include row). **Files:** `src/translation/request.ts`. 400 on `chat-completions`; log+drop on `anthropic-messages` (no Anthropic equivalent). Same per-target split as task 2.
- [ ] 4. Log + drop `store` on both cross-surface targets. **Requirement:** same as 1 (store row). **Files:** `src/translation/request.ts`. When `targetUpstreamSurface` is `chat-completions` OR `anthropic-messages` and `request.store` is present, emit `log.warn` with `{ field: "store", value, upstreamSurface }` and omit the field. Confirm the Responses-native diagonal is unaffected.

### B. Responses-direction `finish_reason` enumeration (gap 4)

- [ ] 5. Add a CC↔Responses finish-reason/status enumeration module. **Requirement:** `Responses finish status SHALL be derived from the upstream finish_reason via an enumeration, not hardcoded`. **Files:** `src/translation/response.ts` (new helpers `mapChatFinishReasonToResponsesStatus` and `mapResponsesStatusToChatFinishReason`). Implement the mapping tables from `design.md`. Unknown values default to `completed`/`stop` (forward-compat). **Note (lossy reverse):** the forward map is many-to-one (`length`/`content_filter`/`stop_sequence` → `incomplete`); the reverse defaults `incomplete` → `length` and does NOT distinguish `content_filter` (deferred to v2 via a future `incomplete_details` sub-field). The forward map MUST still emit `content_filter` → `incomplete` so a future sub-reason has the upstream value to carry.
- [ ] 6. Apply the enumeration in the forward Responses output builder. **Requirement:** same as 5. **Files:** `src/translation/response.ts` (`translateChatCompletionResponse`). Set `ResponsesStyleResponse.status` from the mapped finish reason instead of always `"completed"`. (Note: today the forward builder omits any finish-reason-equivalent field; this task populates `status` from the upstream `finish_reason` captured in `normalizeChoice`.)
- [ ] 7. Apply the enumeration in the reverse Responses→CC translator. **Requirement:** same as 5. **Files:** `src/translation/response.ts` (`translateResponsesResponseToChatCompletion`). Replace the hardcoded `toolCalls.length > 0 ? "tool_calls" : "stop"` with the mapped status→finish_reason, preserving the `tool_calls` override when tool calls are present.

### C. `tool_choice` threading via `TranslationOptions` (gap 5)

- [ ] 8. Extend `ResponseTranslationOptions` with `tool_choice`; widen the output type. **Requirement:** `tool_choice SHALL be threaded through TranslationOptions, not hardcoded`. **Files:** `src/translation/response.ts` (interface: add `tool_choice?: ResponsesToolChoice`), `src/contracts.ts` (`ResponsesStyleResponse.tool_choice` widened from `string` to `ResponsesToolChoice` so the object form serializes correctly). The OpenAI Responses API returns `tool_choice` in the same string-or-object form the request accepts — the widened type matches that authority. Add a type-level test that the object variant round-trips without string coercion.
- [ ] 9. Emit the threaded `tool_choice` in the Responses output. **Requirement:** same as 8. **Files:** `src/translation/response.ts` (`translateChatCompletionResponse`). Use `options.tool_choice` when present; fall back to `hasToolCalls ? "auto" : "none"` when absent (behavior-preserving for unthreaded callers).
- [ ] 10. Thread `tool_choice` at the pipeline call site(s). **Requirement:** same as 8. **Files:** the request pipeline / route handler that invokes `translateChatCompletionResponse` (capture the parsed `ResponseRequest.tool_choice` at request time and pass it via options). Enumerate every call site so fidelity is not partial.

### D. Anthropic `thinking` block observability (gap 6)

- [ ] 11. Make `thinking` delta drops observable in the Anthropic→CC stream translator. **Requirement:** `Anthropic thinking blocks SHALL be logged and dropped, not silently skipped`. **Files:** `src/translation/anthropic/stream.ts` (`AnthropicStreamToChatTranslator.handleEvent`, `content_block_delta` case). Add an explicit `thinking`/`thinking_delta`/`signature_delta` branch that emits `log.warn` once per translator instance (guard boolean) and returns `[]`. Confirm non-thinking unknown delta types are not noisy.

### E. CC remote image URLs to Anthropic (gap 7)

- [ ] 12. Extend `AnthropicImageSource` to permit a `url` variant. **Requirement:** `Remote CC image URLs SHALL pass through to Anthropic-native models`. **Files:** `src/contracts.ts` (`AnthropicImageSource` → discriminated union with `{ type: "url"; url: string }`).
- [ ] 13. Accept `http(s)` image URLs in the CC→Anthropic reverse translator. **Requirement:** same as 12. **Files:** `src/translation/anthropic/request.ts` (`chatContentPartToAnthropicBlocks`, `dataUrlToAnthropicImageSource` or a new `imageUrlToAnthropicImageSource`). Detect scheme: `data:` → base64 path; `http:`/`https:` → `{ type: "image", source: { type: "url", url } }`. Validate URL well-formedness; 400 on malformed non-URL strings.
- [ ] 14. Round-trip the `url` source in the forward Anthropic→CC image translator. **Requirement:** same as 12 (round-trip fidelity). **Files:** `src/translation/anthropic/request.ts` (`imageBlockToChatPart`). A `url` source maps to a CC `image_url` part carrying the same URL.

### F. Shared / cross-cutting

- [ ] 15. Ensure the reject-400 errors render in the Responses surface error envelope. **Requirement:** `reasoning`/`include` rejections + error shape. **Files:** the surface error renderer used by the Responses route (`sendRouteError` or equivalent). Confirm the typed errors from tasks 2–3 surface as HTTP 400 with the field name, matching the existing Responses error convention.
- [ ] 16. Add/extend tests for each of the seven requirements. **Requirement:** all. **Files:** test suite. Cover: reject `reasoning`/`include` on pivot path (400) and passthrough on diagonal; log+drop `store`; forward + reverse finish_reason enumeration per table value (incl. unknown→default); `tool_choice` threading (required/named/auto/none) and fallback when unthreaded; `thinking` log-once + drop; remote `https` URL passthrough + malformed-URL 400 + `data:` still works. Prefer behavior/integration tests per the global testing rules.

## Stage 4 — Verification
- [ ] 17. Run `openspec validate translation-fidelity` (must pass) and the full test suite. Confirm the three-endpoint smoke test (`/v1/responses`, `/v1/messages`, `/v1/chat/completions` on `PORT=3001`) still responds successfully to both prompts (`Hi`, `List all files in the current directory`). Stop the instance after. (Stage 4 — not Architect.)
