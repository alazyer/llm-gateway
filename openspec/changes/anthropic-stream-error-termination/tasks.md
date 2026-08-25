## 1. Termination fix — route upstream error through `fail()`

- [ ] 1.1 In `src/translation/anthropic/stream.ts`, widen the private `fail(message: string)` method to `fail(message: string, type: string = "api_error")` and use `type` in the emitted event's `error.type` field (currently hard-coded to `"api_error"`). No other change to `fail()`'s body: it still sets `this.terminal = true` first.
- [ ] 1.2 Replace the inline `error`-event construction in the `if (payload.error !== undefined)` branch (`stream.ts:287-301`) with field extraction + a `fail()` call:
  - Guard `payload.error` with `isRecord` (fall back to `{}`), exactly as today.
  - Extract `type` from `error.type` when it is a string, else `"api_error"`.
  - Extract `message` from `error.message` when it is a string, else `"Upstream stream returned an error."`.
  - `return [this.fail(message, type)]`.
  - Preserve the exact emitted `error` event JSON shape (`{ type: "error", error: { type, message } }`). The only behavioral delta is that `this.terminal` is now `true`.
- [ ] 1.3 Confirm `push()` (lines 241-244) and `flush()` (lines 251-253) require no change — their existing `if (this.terminal)` guards now correctly short-circuit after the error. Do not modify them.

## 2. Test parity — port edge-case tests to the Anthropic stream translator

All new tests land in `tests/anthropic-translation.test.ts`, inside the existing `createAnthropicMessageStreamTranslator` describe block (which holds the single happy-path test). Preserve the happy-path test. Reuse the `parseSseEvent` helper already defined in the file.

- [ ] 2.1 **Error mid-stream terminates and emits no further events** — `push()` a valid content chunk, then `push()` a chunk with `error: { type: "overloaded_error", message: "Overloaded" }`, then `push()` a second valid content chunk. Assert: the error `push()` returns exactly one `error` event with `error.type: "overloaded_error"` and `error.message: "Overloaded"`; the second content `push()` returns `[]`.
- [ ] 2.2 **Buffered frames after an error are not emitted** — `push()` a single buffer containing an error frame `\n\n`-concatenated with a valid content frame. Assert: only the `error` event is emitted; the content frame is dropped.
- [ ] 2.3 **push/flush are no-ops after a terminal error** — after an upstream error, call `push()` with a new chunk and `flush()`; assert both return `[]`.
- [ ] 2.4 **Missing error fields fall back to defaults** — `push()` a chunk with `error: {}`; assert the `error` event has `error.type: "api_error"` and a non-empty `error.message`.
- [ ] 2.5 **Non-object error payload does not throw** — `push()` a chunk with `error: "boom"`; assert no throw and a terminal `error` event with `error.type: "api_error"`.
- [ ] 2.6 **Malformed JSON in SSE data** — `push("data: {bad json}\n\n")`; assert a terminal `error` event indicating invalid JSON.
- [ ] 2.7 **SSE frame missing data field** — `push("event: ping\n\n")` (or a frame with no `data:` line); assert a terminal `error` event indicating a missing data field.
- [ ] 2.8 **Incomplete SSE frame at stream end** — `push("data: {\"id\":...}")` (no trailing `\n\n`) then `flush()`; assert a terminal `error` event indicating an incomplete frame.
- [ ] 2.9 **[DONE] before any chunks** — `push("data: [DONE]\n\n")` as the first frame; assert a terminal `error` event indicating no upstream response chunk was received.
- [ ] 2.10 **Identity field changes mid-stream** — `push()` a first chunk with `id: "A"`, then a second chunk with `id: "B"`; assert a terminal `error` event indicating inconsistent `chunk.id`.
- [ ] 2.11 **Empty choices array** — `push()` a non-terminal chunk with `choices: []`; assert a terminal `error` event indicating `choices` must be non-empty.
- [ ] 2.12 **Tool-use block streaming** — `push()` a chunk with `delta.tool_calls` (index, id, name, arguments deltas), then a terminal chunk (`finish_reason: "tool_calls"`, usage) + `[DONE]`; assert the full `content_block_start` / `content_block_delta` (input_json_delta) / `content_block_stop` / `message_delta` (stop_reason `tool_use`) / `message_stop` sequence in order.
- [ ] 2.13 **Uncommon stop_reason mapping** — terminal chunks with `finish_reason: "length"` and `finish_reason: "content_filter"`; assert the `message_delta` `stop_reason` maps correctly (via `mapChatFinishReasonToAnthropic`).

## 3. Final validation

- [ ] 3.1 Run `openspec validate anthropic-stream-error-termination` and resolve any errors.
- [ ] 3.2 Run `pnpm typecheck` and confirm 0 errors.
- [ ] 3.3 Run `pnpm test` and confirm all new + existing Anthropic translator tests pass (root `vitest.config.ts` discovers `tests/**/*.test.ts`).
- [ ] 3.4 Run the full `pnpm test:all` and confirm no regressions in the Responses translator or any other suite.
