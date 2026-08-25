# stream-translation-coverage Specification

## Purpose
Comprehensive test coverage for SSE stream translators, response translation, request translation, and copilot-proxy stream adapters. This change strengthens the `AnthropicMessageStreamTranslator` coverage requirement and adds the missing error-path, malformed-SSE, tool-use, and split-frame scenarios. These extend Anthropic edge-case coverage beyond what either translator currently tests: the OpenAI Responses suite (`tests/response-translation.test.ts`) has only one malformed-SSE test and none for split-frame, `[DONE]`-before-chunks, identity-drift, or empty-choices, so only the malformed-SSE pattern is a direct port — the rest are net-new coverage authored by this spec.

## MODIFIED Requirements

### Requirement: AnthropicMessageStreamTranslator SHALL have comprehensive edge-case test coverage

The `AnthropicMessageStreamTranslator` class in `src/translation/anthropic/stream.ts` SHALL have test cases covering tool-use streaming, stop reasons, error termination, malformed SSE, and split-frame (incomplete-chunk) handling — reaching parity with the `ChatCompletionStreamTranslator` coverage in `tests/response-translation.test.ts`. The single existing happy-path test SHALL be preserved. The existing "Error event mid-stream" scenario is strengthened from "propagate the error information" to assert that the stream terminates and emits no further events.

#### Scenario: Tool-use block streaming
- **WHEN** a stream contains `delta.tool_calls` with an `index`, `id`, `function.name`, and incremental `function.arguments` deltas, followed by a terminal chunk with `finish_reason: "tool_calls"` and `[DONE]`
- **THEN** the translator SHALL emit `content_block_start` (type `tool_use`, with `id`, `name`, `input: {}`), `content_block_delta` (type `input_json_delta` with each partial_json), `content_block_stop`, `message_delta` (stop_reason `tool_use`), and `message_stop` in order

#### Scenario: Uncommon stop_reason values
- **WHEN** a terminal chunk has `finish_reason: "length"` or `finish_reason: "content_filter"`
- **THEN** the translator SHALL map these to the corresponding Anthropic `stop_reason` values in the `message_delta` event

#### Scenario: Error event mid-stream
- **WHEN** a valid SSE chunk contains an `error` field, followed by further valid chunks
- **THEN** the translator SHALL emit exactly one terminal `error` event and SHALL propagate the error information
- **AND** the translator SHALL emit no further content or terminal events for the subsequent chunks
- **AND** subsequent `push()` calls SHALL return an empty array

#### Scenario: Stream ends without terminal event
- **WHEN** the upstream stream ends (via `flush()`) without a `finish_reason` chunk or `[DONE]`
- **THEN** the translator SHALL emit a terminal `error` event indicating the stream ended before the Anthropic message completed

#### Scenario: Malformed JSON in SSE data
- **WHEN** an SSE frame contains invalid JSON in the `data` field (e.g., `data: {bad json}`)
- **THEN** the translator SHALL emit a terminal `error` event indicating the SSE data must be valid JSON

#### Scenario: SSE frame missing data field
- **WHEN** an SSE frame has an `event` line but no `data` line
- **THEN** the translator SHALL emit a terminal `error` event indicating the frame is missing a data field

#### Scenario: Incomplete SSE frame at stream end
- **WHEN** `push()` receives a partial SSE frame (no trailing `\n\n`) followed by `flush()`
- **THEN** the translator SHALL emit a terminal `error` event indicating the upstream stream ended with an incomplete SSE frame

#### Scenario: [DONE] before any chunks
- **WHEN** the first frame received is `data: [DONE]`
- **THEN** the translator SHALL emit a terminal `error` event indicating no upstream response chunk was received

#### Scenario: Identity field changes mid-stream
- **WHEN** a chunk has a different `id` value than the first chunk
- **THEN** the translator SHALL emit a terminal `error` event indicating inconsistent `chunk.id`

#### Scenario: Empty choices array
- **WHEN** a non-terminal chunk has `choices: []`
- **THEN** the translator SHALL emit a terminal `error` event indicating `choices` must be a non-empty array
