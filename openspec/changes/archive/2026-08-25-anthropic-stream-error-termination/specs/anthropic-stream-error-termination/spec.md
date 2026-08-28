# anthropic-stream-error-termination Specification

## Purpose
Define the contract that an upstream error observed mid-stream terminates the Anthropic `/v1/messages` stream translation: exactly one terminal `error` event is emitted, no content or terminal events follow it, and the translator becomes terminal so subsequent `push()` and `flush()` calls are no-ops. This mirrors the termination contract already implemented by the OpenAI Responses stream translator (`ChatCompletionStreamTranslator`).

## ADDED Requirements

### Requirement: An upstream error mid-stream SHALL terminate the Anthropic message stream

When an upstream Chat Completions stream chunk carries an `error` field, the `AnthropicMessageStreamTranslator` (`src/translation/anthropic/stream.ts`) SHALL route the error through its terminal-failure path (`fail()`), setting `this.terminal = true`, instead of emitting an `error` event and continuing to process subsequent frames.

Error-field extraction SHALL use type-narrowing guards with fallbacks (`typeof x === "string"` checks with `api_error` / default-message fallbacks) — it SHALL NOT use throwing validators such as `expectString`. This preserves the no-throw contract of the Anthropic error branch and is an intentional divergence from the OpenAI Responses translator's `handleUpstreamError()`, which calls `expectString` and throws on a non-string field.

#### Scenario: Upstream error mid-stream terminates and emits no further events
- **WHEN** `push()` receives a valid SSE chunk with a non-empty `error` field, followed (in a subsequent `push()` call) by a second valid chunk carrying `delta.content`
- **THEN** the translator SHALL emit exactly one `error` SSE event on the first chunk
- **AND** the translator SHALL emit no `content_block_delta`, `message_delta`, `message_stop`, or any other event for the second chunk
- **AND** the second `push()` SHALL return an empty array

#### Scenario: Buffered frames after an upstream error are not emitted
- **WHEN** a single `push()` call delivers multiple SSE frames in one buffer, where an earlier frame carries an `error` field and a later frame is a valid content chunk
- **THEN** the translator SHALL emit the `error` event for the error frame
- **AND** the translator SHALL stop processing the buffer at the error frame
- **AND** the valid content chunk later in the same buffer SHALL NOT be emitted

#### Scenario: push and flush are no-ops after a terminal error
- **WHEN** an upstream error has terminated the stream and `push()` or `flush()` is called again
- **THEN** `push()` SHALL return an empty array without decoding or buffering the new chunk
- **AND** `flush()` SHALL return an empty array without emitting an incomplete-frame or premature-end error

#### Scenario: Upstream error type and message are preserved in the error event
- **WHEN** an upstream error payload has `error: { type: "overloaded_error", message: "Overloaded" }`
- **THEN** the emitted `error` SSE event SHALL carry `error.type` equal to `"overloaded_error"` and `error.message` equal to `"Overloaded"`

#### Scenario: Missing error fields fall back to defaults
- **WHEN** an upstream error payload has `error: {}` (no `type`, no `message`)
- **THEN** the emitted `error` SSE event SHALL carry `error.type` equal to `"api_error"` and a non-empty fallback `error.message`

#### Scenario: Non-object error payload is handled without throwing
- **WHEN** an upstream error payload has `error: "string-not-object"`
- **THEN** the translator SHALL NOT throw
- **AND** the translator SHALL emit a terminal `error` event with `error.type` equal to `"api_error"` and a non-empty `error.message`
