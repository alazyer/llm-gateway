## Context

The LLM Gateway translates OpenAI `/chat/completions` stream chunks into three downstream shapes: OpenAI Responses, OpenAI Chat Completions, and Anthropic `/v1/messages`. Two of the three stream translators (`src/translation/stream.ts` for Responses, `src/translation/anthropic/stream.ts` for Anthropic) share a near-identical `push()` → `translateFrame()` → `handleChunk()` skeleton: a `\n\n`-delimited buffer loop, an `extractDataFrame` + `JSON.parse` stage, a `payload.error` branch, and a terminal-state flag that short-circuits the loop and `flush()`.

The Responses translator handles upstream errors correctly: it routes `payload.error` through `handleUpstreamError()` → `fail()`, which sets `this.terminal = true` and emits a single `response.failed` event. The Anthropic translator's `payload.error` branch (`stream.ts:287-301`) instead emits an `error` event inline and returns *without* touching `terminal` — so the loop keeps going and valid chunks follow the error.

This change makes the Anthropic error path match the Responses contract. It is specification-only in this stage.

## Goals / Non-Goals

**Goals:**
- Make an upstream error mid-stream terminate the Anthropic message stream: exactly one `error` event, no content following it, `push()`/`flush()` no-ops afterward.
- Preserve the existing `error` SSE event shape and the upstream `type`/`message` field extraction (with the same fallbacks).
- Lock the fix in with test parity: port the error-path, malformed-SSE, tool-use, and split-frame test patterns from the Responses translator tests.

**Non-Goals:**
- Refactoring the shared streaming skeleton (buffer/decode/extract/parse).
- Changing the `error` event JSON wire shape.
- Touching the Responses translator (reference only) or non-streaming translation.
- Upstream-resilience features (timeout, abort, 504 synthesis) — Improvement #2.

## Decisions

### 1. Re-route through the existing `fail()`, do not add a new method

The Anthropic translator already has a `fail(message)` method (`stream.ts:500-509`) that sets `this.terminal = true` and emits the canonical `error` SSE event. The fix is to route the `payload.error` branch through it, mirroring how the Responses translator's `handleUpstreamError()` is a thin wrapper over its `fail(message, type)`.

**Why not add a `handleUpstreamError()` method identical to the Responses one?** The Responses `fail()` takes a `(message, type)` pair and emits a `response.failed` event whose `response_id` / partial-response fields differ from the Anthropic `error` event shape. The Anthropic `fail()` already produces the correct Anthropic `error` event shape (`type: "error"`, `error: { type, message }`). Duplicating the Responses method signature here would either (a) change the Anthropic `error` event shape (rejected — wire format is a non-goal) or (b) add a wrapper that does nothing `fail()` doesn't already do. The minimal, correct fix is to extract `type`/`message` from the upstream error payload with the existing field-extraction logic and call `this.fail(message)` — extending `fail()` to accept an optional `type` so the upstream error type is preserved rather than collapsed to the hard-coded `"api_error"`.

**Field extraction must stay non-throwing.** The Responses `handleUpstreamError()` (`src/translation/stream.ts:617-622`) extracts `message`/`type` via `expectString`, which **throws** on a non-string field. The Anthropic branch must NOT adopt that behavior: it uses type-narrowing guards (`typeof error.type === "string"`, `typeof error.message === "string"`) with fallbacks, preserving the no-throw contract. This is now a normative invariant in the ADDED spec requirement, not just a design note — a Coder told to "mirror `handleUpstreamError()`" must mirror the *termination*, not the throwing extraction.

**Concrete shape of the fix** (specification, not implementation — the Planner/Coder owns the exact lines):
- Extend `fail(message: string)` to `fail(message: string, type: string = "api_error")` and use `type` in the emitted event's `error.type`.
- Replace the inline `error`-event construction at `stream.ts:287-301` with extraction of `message`/`type` from `payload.error` (preserving the current `isRecord` guard, the `typeof error.type === "string"` / `typeof error.message === "string"` checks, and the `"api_error"` / `"Upstream stream returned an error."` fallbacks) followed by `return [this.fail(message, type)]`.

This keeps the emitted event byte-identical to today's for the populated-field case, while adding termination and preserving the upstream `type` when present (today the upstream `type` is already preserved — the change is only that the stream now *stops*).

The Anthropic default `type` (`api_error`) and message (`Upstream stream returned an error.`) are intentionally NOT aligned with the Responses translator's defaults (`upstream_error` / `upstream stream returned an error without a message.`). Aligning them would change the Anthropic `error` event wire shape, which is a non-goal. The fix mirrors the `handleUpstreamError()` **termination** contract (route through `fail()` → set `terminal`), not its defaults or its throwing field-extraction.

### 2. Termination contract: error path sets `terminal`, just like `complete()` and `fail()`

The normative property is: once an upstream error is observed, `this.terminal === true` for the rest of the translator's life. This is already the contract `complete()` (line 444) and `fail()` (line 501) enforce; the error branch is the lone holdout. Because `fail()` sets `terminal`, routing through it satisfies the contract for free — and the existing `push()` loop guard `if (this.terminal) { this.buffer = ""; break; }` (lines 241-244) and `flush()` guard (lines 251-253) then correctly short-circuit. No changes to `push()`/`flush()`/`complete()` are required.

### 3. Test coverage: extend, do not claim parity with the Responses suite

The Anthropic translator emits Anthropic event types (`message_start`, `content_block_delta`, `message_stop`, `error`), not Responses types (`response.created`, `response.failed`, …). So the new tests assert Anthropic event shapes, not Responses payloads. Only the malformed-SSE *pattern* is a direct port from `tests/response-translation.test.ts` (its single `data: {bad json}` → `response.failed` test at line 316). The remaining scenarios — error-mid-stream-terminates, missing data field, incomplete frame at flush, tool-use streaming lifecycle, `[DONE]` before chunks, identity drift, empty choices — are **net-new**: the Responses suite has zero tests for them. The "parity" framing in earlier drafts was overstated and is corrected here so the Verifier does not cross-check against Responses tests that do not exist.

The tests land in the existing `tests/anthropic-translation.test.ts` `createAnthropicMessageStreamTranslator` describe block (which currently holds the single happy-path test), not a new file — keeping the Anthropic translator's tests in one place. New tests are discovered by Improvement #1's `vitest.config.ts` (`tests/**/*.test.ts`).

The exact in-scope scenario set is normative in `specs/` (see scenarios). It is chosen to cover the Anthropic translator's error/malformed/tool/incomplete edge cases, not to exhaustively enumerate every upstream shape.

### 4. The existing `stream-translation-coverage` "Error event mid-stream" scenario is strengthened, not duplicated

The current spec scenario (spec line 60-62) asserts only "the translator SHALL propagate the error information." That assertion is true today and would remain true after a naive fix that emits the error but still keeps looping — so it does *not* catch the bug. Strengthening it to assert termination ("SHALL emit exactly one terminal `error` event and no further events") makes the spec actually test the property that is broken. The new `anthropic-stream-error-termination` capability holds the normative termination contract; `stream-translation-coverage` holds the test-coverage enumeration. Both are modified by this change.

## Risks / Trade-offs

- **Behavior change is observable to Anthropic clients that relied on post-error content.** A client that consumed `content_block_delta` events arriving *after* an `error` event was relying on undefined behavior (the Anthropic contract treats `error` as terminal). The fix removes that content. This is the intended correctness fix, not a regression. Mitigation: the test suite asserts the new contract; no mitigation is owed to consumers of the old, broken behavior.
- **Preserving the upstream `error.type` vs. collapsing to `"api_error"`.** The current code already preserves the upstream `type` when it is a string (lines 293-294). Routing through `fail(message, type)` preserves this exactly; the only behavioral delta is termination. No risk beyond what the audit already verified.
- **`fail()` signature change is internal.** `fail` is a private method; widening its signature with a defaulted parameter is non-breaking. No external API surface.
- **Test parity is asserted, not exhaustive.** The ported scenario set reaches parity with the OpenAI translator's *error/malformed/tool/incomplete* coverage categories. It does not assert every upstream chunk variant (e.g., every `stop_reason` mapping) — those are covered separately and are not in scope.
