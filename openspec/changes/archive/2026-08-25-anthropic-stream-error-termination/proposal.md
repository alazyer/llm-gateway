## Why

The LLM Gateway's Anthropic `/v1/messages` stream translator does not terminate when an upstream error arrives mid-stream. When an OpenAI-shaped upstream chunk carries an `error` field, `AnthropicMessageStreamTranslator` emits an `error` SSE event and returns — **without** setting `this.terminal = true` or calling `this.fail()`. The `push()` loop then keeps translating subsequent frames, so valid content chunks can be emitted *after* an error event, and the stream does not close until a later `[DONE]` or flush. A downstream Anthropic client therefore receives `error` followed by further `content_block_delta` / `message_stop` events — an incoherent stream that violates Anthropic's "terminal error" contract.

The correct behavior already exists in-repo: the OpenAI Responses translator (`ChatCompletionStreamTranslator`) routes the upstream error payload through `handleUpstreamError()` → `fail()`, which sets `this.terminal = true` and emits a single terminal failure event. The Anthropic translator should mirror that contract.

This is **Improvement #4 of 5** in the parent "LLM Gateway Top 5 Improvements" plan (COM-389), sequenced second because it is the smallest, highest-confidence correctness fix in the set — a bounded bug with a known-correct reference implementation already in the codebase.

### Verified audit evidence

1. **Non-terminal error path** — `src/translation/anthropic/stream.ts:287-301`: the `if (payload.error !== undefined)` branch emits an `error` SSE event and returns the array without setting `this.terminal = true`. Contrast `complete()` (line 444) and `fail()` (line 501), both of which set `this.terminal = true` first.
2. **`push()` keeps looping after the error** — `src/translation/anthropic/stream.ts:240-244`: `frames.push(...this.translateFrame(frame))` then `if (this.terminal) { break; }`. Because the error path never sets `terminal`, the loop does not break and continues processing buffered frames. Subsequent valid chunks are emitted after the error event.
3. **Reference implementation is correct** — `src/translation/stream.ts:304-306`: the Responses translator routes `payload.error` through `this.handleUpstreamError(payload.error)`, which calls `this.fail(message, type)`, which sets `this.terminal = true` (`stream.ts:628`) and emits a single terminal `response.failed` event. No chunks follow it.
4. **Coverage gap — test parity** — The Anthropic stream translator has **1 happy-path test** (`tests/anthropic-translation.test.ts:208-289`) versus **11 tests** for the OpenAI Responses translator in `tests/response-translation.test.ts`. The Responses suite is sparse on the exact edge cases the Anthropic translator lacks: it has exactly **one** malformed-SSE test (`data: {bad json}` → `response.failed`, `tests/response-translation.test.ts:316`) and **zero** tests for split-frame/incomplete-frame, `[DONE]`-before-chunks, identity-drift, or empty-choices. So this change does not "port" those scenarios from the Responses suite — it *authors* new Anthropic edge-case coverage, drawing on the Responses malformed-SSE *pattern* as the one direct port and adding the remaining scenarios as net-new coverage. The existing `stream-translation-coverage` spec *names* an "Error event mid-stream" scenario for the Anthropic translator (spec line 60-62) but asserts only "propagate the error information" — it does not assert termination, which is precisely the property that is broken.

### Impact × Feasibility

Impact 5 · Feasibility 5 — a confirmed, bounded correctness bug with a known-correct reference implementation already in-repo. The fix is a single branch re-routing through the existing `fail()` method; the risk surface is the error path only.

## What Changes

A single OpenSpec change covering two coupled deliverables — the termination fix and the test parity that locks it in:

- **Termination fix**: re-route the Anthropic stream error payload (`src/translation/anthropic/stream.ts:287-301`) through the translator's existing `fail()` method so that `this.terminal` is set to `true`. After an upstream error, no further content/terminal events are emitted and the `push()` loop breaks. The emitted `error` SSE event must preserve the upstream error's `type` and `message` when present (current field-extraction behavior), falling back to `"api_error"` / a default message when absent — matching the reference translator's `handleUpstreamError()` defaults.
- **Test parity**: extend Anthropic stream-translator edge-case coverage beyond what either translator currently tests, drawing on the malformed-SSE *pattern* from the Responses translator tests (`tests/response-translation.test.ts`) as the one direct port, and authoring the remaining error-path, tool-use, split-frame/incomplete-frame, `[DONE]`-before-chunks, identity-drift, and empty-choices scenarios as net-new coverage. The exact in-scope scenario set is enumerated in `specs/anthropic-stream-error-termination/spec.md` and `specs/stream-translation-coverage/spec.md`. The existing happy-path test is preserved.

## Capabilities

### Modified Capabilities

- `anthropic-stream-error-termination` (new capability): the normative contract that an upstream error mid-stream terminates the Anthropic message stream — exactly one terminal `error` event, no content following it, `push()`/`flush()` become no-ops afterward.
- `stream-translation-coverage`: strengthen the existing `AnthropicMessageStreamTranslator` test-coverage requirement from "propagate the error information" to "terminate the stream and emit no further events," and add the missing error-path / malformed-SSE / tool-use / split-frame scenarios. These extend Anthropic edge-case coverage beyond what either translator currently tests (the Responses suite has only one malformed-SSE test and none for split-frame / `[DONE]`-before-chunks / identity-drift / empty-choices); the malformed-SSE pattern is the one direct port, the rest are net-new.

## Impact

- **Code**: `src/translation/anthropic/stream.ts` — the single error branch at lines 287-301 is re-routed through `fail()`. No other runtime code changes. No SSE wire-format change; the emitted `error` event shape is unchanged.
- **APIs**: None. The Anthropic `/v1/messages` SSE contract is unchanged in shape — what changes is that the stream now *stops* after the error event instead of continuing.
- **Dependencies**: None.
- **Config**: None.
- **Tests**: `tests/anthropic-translation.test.ts` gains net-new edge-case tests (error termination, malformed JSON, missing data field, incomplete frame at flush, tool-use streaming, `[DONE]`-before-chunks, identity-drift, empty-choices) plus the one direct port (malformed-SSE pattern) from `tests/response-translation.test.ts`. New tests land under `tests/**/*.test.ts` so Improvement #1's `vitest.config.ts` discovers them.

## Non-goals

- **Do not refactor the broader streaming architecture.** Only the Anthropic error branch changes; the buffer/decode/translate-frame machinery stays as-is.
- **Do not change the SSE wire format.** The `error` event JSON shape (`type`, `error.type`, `error.message`) is preserved.
- **Do not touch the OpenAI Responses translator** (`src/translation/stream.ts`). It is the *reference*, not the target.
- **Do not add upstream-resilience concerns** — timeout enforcement, disconnect-abort, or 504 synthesis belong to Improvement #2 (upstream-resilience), not here. This change only fixes termination *given* an upstream error payload that has already arrived.
- **Do not change non-streaming translation** (`translateChatCompletionResponseToAnthropic`, `buildChatCompletionRequestFromAnthropic`). Their coverage is separately specified in `stream-translation-coverage` and is not in scope for parity porting here.
- **No code implementation in this (Architect / Specification) stage** — this change produces specs only.
