# Tasks — translation-fidelity

**Implementation status:** all tasks are implemented (commit `916aece`, merged via `f02a45f`). Task checkboxes reflect the verified state. The `impl-plan.md` is the Planner's Stage 2 artifact and is preserved as-is for reference; it is not owned by the Architect.

Ordered implementation tasks for Stage 2/3. Each task cites the requirement it satisfies (see `specs/translation-fidelity/spec.md`) and the target file(s). The Architect owns the spec and task breakdown only; implementation and verification are Stage 2/3.

## Stage 2 — Planning
- [x] 0. Planner produces the implementation plan from these tasks (Stage 2). Not an implementation task.

## Stage 3 — Implementation

### A. Responses request fields with no pivot equivalent (gaps 1–3)

- [x] 1. Thread the target upstream surface into the Responses→CC request translator. **Requirement:** `Responses request fields with no target-surface equivalent SHALL be rejected or dropped per target surface, not silently lost`. **Files:** `src/translation/request.ts` (`buildChatCompletionRequest` at `:429`), `src/routes/responses.ts` (the two CC-pivot call sites at `:298` and `:317`). **Implemented:** `ChatCompletionRequestOptions` (`request.ts:55-60`) carries `targetUpstreamSurface?: UpstreamSurface` and `log?: TranslatorLogger`. Both call sites pass `{ targetUpstreamSurface: upstreamSurface, log }` via `wrapFieldErrors`.
- [x] 2. Reject `reasoning` on the Chat-Completions target; log+drop on the Anthropic-Messages target. **Implemented:** `request.ts:449-461` — `TranslatorFieldError("reasoning", …)` thrown on `chat-completions`; `log.warn` with deferral note on `anthropic-messages`. Responses-native diagonal unaffected.
- [x] 3. Reject `include` on the Chat-Completions target; log+drop on the Anthropic-Messages target. **Implemented:** `request.ts:464-475` — same per-target split as task 2.
- [x] 4. Log + drop `store` on both cross-surface targets. **Implemented:** `request.ts:478-483` — `log.warn({ field: "store", value, upstreamSurface })` on both `chat-completions` and `anthropic-messages`.

### B. Responses-direction `finish_reason` enumeration (gap 4)

- [x] 5. Add a CC↔Responses finish-reason/status enumeration module. **Implemented:** `src/translation/finish-reasons.ts:1-71` — `mapChatFinishReasonToResponsesStatus` and `mapResponsesStatusToChatFinishReason`. Unknown values default to `completed`/`stop` (forward-compat).
- [x] 6. Apply the enumeration in the forward Responses output builder. **Implemented:** `src/translation/response.ts:261-267` — iterates choices, sets `responseStatus = "incomplete"` if any choice maps to `incomplete`; otherwise `"completed"`.
- [x] 7. Apply the enumeration in the reverse Responses→CC translator. **Implemented:** `src/translation/response.ts:362-365` — `mapResponsesStatusToChatFinishReason(response.status, toolCalls.length > 0)`.

### C. `tool_choice` threading via `TranslationOptions` (gap 5)

- [x] 8. Extend `ResponseTranslationOptions` with `tool_choice`; widen the output type. **Implemented:** `src/translation/response.ts:19` — `tool_choice?: ResponsesToolChoice` on `ResponseTranslationOptions`; `response.ts:66` — `ResponsesStyleResponse.tool_choice: ResponsesToolChoice`.
- [x] 9. Emit the threaded `tool_choice` in the Responses output. **Implemented:** `src/translation/response.ts:278` — `tool_choice: options.tool_choice ?? (hasToolCalls ? "auto" : "none")`.
- [x] 10. Thread `tool_choice` at the pipeline call site(s). **Implemented:** `src/routes/request-parsers.ts:262-264` — `buildTranslationOptions` copies `request.tool_choice` into `options.tool_choice`. Covers both call sites in `responses.ts:298` and `:317`.

### D. Anthropic `thinking` block observability (gap 6)

- [x] 11. Make `thinking` delta drops observable in the Anthropic→CC stream translator. **Implemented:** `src/translation/anthropic/stream.ts:715-733` — explicit `thinking`/`thinking_delta`/`signature_delta` branch; `thinkingDroppedLogged` guard at `:553`.

### E. CC remote image URLs to Anthropic (gap 7)

- [x] 12. Extend `AnthropicImageSource` to permit a `url` variant. **Implemented:** `src/contracts.ts:216-218` — discriminated union: `{ type: "base64"; … } | { type: "url"; url: string }`.
- [x] 13. Accept `http(s)` image URLs in the CC→Anthropic reverse translator. **Implemented:** `src/translation/anthropic/request.ts:705-737` — `chatContentPartToAnthropicBlocks` detects `data:`/`http(s):` scheme; `http(s)` → `{ type: "url", url }`; malformed → `TranslatorFieldError`.
- [x] 14. Round-trip the `url` source in the forward Anthropic→CC image translator. **Implemented:** `src/translation/anthropic/request.ts:287-300` — `imageBlockToChatPart` branches on `source.type`: `url` → `{ type: "image_url", image_url: { url } }`; `base64` → `toDataUrl` path.

### F. Shared / cross-cutting

- [x] 15. Ensure the reject-400 errors render in the Responses surface error envelope. **Implemented:** `src/routes/request-parsers.ts:228-237` — `wrapFieldErrors` catches `TranslatorFieldError` and throws `RouteError(400, error.message, { field: error.field })`. Both CC-pivot call sites in `responses.ts` wrapped.
- [x] 16. Add/extend tests for each of the seven requirements. **Implemented:** test suites cover all seven requirements (see `tests/` directory).

## Stage 4 — Verification
- [x] 17. Run `openspec validate translation-fidelity` (must pass) and the full test suite. Confirm the three-endpoint smoke test (`/v1/responses`, `/v1/messages`, `/v1/chat/completions` on `PORT=3001`) still responds successfully to both prompts (`Hi`, `List all files in the current directory`). Stop the instance after. (Stage 4 — not Architect.)
