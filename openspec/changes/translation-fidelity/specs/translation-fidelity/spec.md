## Purpose
Define the gateway's translation-fidelity discipline: a request or response field accepted by a surface parser SHALL be mapped through, rejected with HTTP 400, or logged-and-dropped — never silently lost — across the Responses ↔ Chat Completions and Anthropic ↔ Chat Completions translation pivots. Covers the seven silent-data-loss sites identified in the COM-518 audit.

**Implementation status:** all requirements are implemented (commit `916aece`, merged via `f02a45f`). Verified against the codebase on 2026-09-10 — see `proposal.md` § Implementation Status for the per-gap verification table.

## ADDED Requirements

### Requirement: Responses request fields with no target-surface equivalent SHALL be rejected or dropped per target surface, not silently lost
The gateway SHALL detect `/responses` request fields that have no equivalent on the target surface (`reasoning`, `include`, `store`) and SHALL apply a per-field, per-target-surface resolution. On a **Chat-Completions-native** target: reject `reasoning` and `include` with HTTP 400; log-and-drop `store`. On an **Anthropic-Messages-native** target: log-and-drop `reasoning` (an equivalent — the `thinking` budget — exists, but its mapping is deferred to v2, so it is not 400), `include`, and `store`. The reject-400 SHALL apply only where no equivalent exists on either side. None of these resolutions SHALL fire on the Responses-native diagonal passthrough, where these fields already flow through untouched. Known fields that have no target-surface equivalent are handled by this requirement regardless of `unknown_field_mode`; `unknown_field_mode` governs only fields the parser does not recognize.

#### Scenario: reasoning is rejected on the cross-surface pivot path
- **WHEN** a `/responses` request includes `reasoning` and the target model's `upstreamSurface` is `chat-completions`
- **THEN** the gateway SHALL return HTTP 400 before upstream dispatch
- **AND** the error body SHALL identify `reasoning` as the unsupported field

#### Scenario: reasoning passes through on the Responses-native diagonal
- **WHEN** a `/responses` request includes `reasoning` and the target model's `upstreamSurface` is `responses`
- **THEN** the gateway SHALL NOT reject the request
- **AND** SHALL forward `reasoning` through the passthrough translator untouched

#### Scenario: include is rejected on the cross-surface pivot path
- **WHEN** a `/responses` request includes `include` and the target model's `upstreamSurface` is `chat-completions`
- **THEN** the gateway SHALL return HTTP 400 before upstream dispatch
- **AND** the error body SHALL identify `include` as the unsupported field

#### Scenario: store is logged and dropped on the cross-surface pivot path
- **WHEN** a `/responses` request includes `store` and the target model's `upstreamSurface` is `chat-completions`
- **THEN** the gateway SHALL NOT reject the request
- **AND** SHALL omit `store` from the translated Chat Completions payload
- **AND** SHALL emit a `log.warn` recording the field name and target surface

#### Scenario: reasoning is logged and dropped on the Anthropic-Messages target
- **WHEN** a `/responses` request includes `reasoning` and the target model's `upstreamSurface` is `anthropic-messages`
- **THEN** the gateway SHALL NOT return HTTP 400 (an equivalent — the `thinking` budget — exists)
- **AND** SHALL omit `reasoning` from the translated Anthropic Messages payload
- **AND** SHALL emit a `log.warn` recording the field name, target surface, and that mapping is deferred

#### Scenario: include is logged and dropped on the Anthropic-Messages target
- **WHEN** a `/responses` request includes `include` and the target model's `upstreamSurface` is `anthropic-messages`
- **THEN** the gateway SHALL NOT return HTTP 400
- **AND** SHALL omit `include` from the translated Anthropic Messages payload
- **AND** SHALL emit a `log.warn` recording the field name and target surface

#### Scenario: store is logged and dropped on the Anthropic-Messages target
- **WHEN** a `/responses` request includes `store` and the target model's `upstreamSurface` is `anthropic-messages`
- **THEN** the gateway SHALL NOT reject the request
- **AND** SHALL omit `store` from the translated Anthropic Messages payload
- **AND** SHALL emit a `log.warn` recording the field name and target surface

#### Scenario: absent pivot-inequivalent fields do not trigger rejection or logging
- **WHEN** a `/responses` request omits `reasoning`, `include`, and `store`
- **THEN** the gateway SHALL translate and dispatch with no fidelity warning and no 400

### Requirement: Responses finish status SHALL be derived from the upstream finish_reason via an enumeration, not hardcoded
The Responses-direction translators SHALL map the upstream `finish_reason` through an explicit enumeration table rather than emitting a hardcoded `"stop"` or `"tool_calls"`. The forward Responses output SHALL carry a `status` derived from the mapped finish reason; the reverse Responses→Chat Completions translator SHALL map the Responses `status` back to a Chat Completions `finish_reason`. Unknown `finish_reason` values SHALL map to the default (`completed` / `stop`) rather than raise.

#### Scenario: length finish_reason maps to incomplete on the forward Responses output
- **WHEN** the upstream Chat Completions response has `finish_reason: "length"`
- **THEN** the Responses-style output `status` SHALL be `incomplete`

#### Scenario: content_filter maps to incomplete
- **WHEN** the upstream Chat Completions response has `finish_reason: "content_filter"`
- **THEN** the Responses-style output `status` SHALL be `incomplete`

#### Scenario: tool_calls finish_reason with tool calls present
- **WHEN** the upstream Chat Completions response has `finish_reason: "tool_calls"` and tool calls are present
- **THEN** the Responses-style output `status` SHALL be `completed`
- **AND** the `output` array SHALL contain the `function_call` items

#### Scenario: reverse Responses→CC maps incomplete to length
- **WHEN** a Responses-style response has `status: "incomplete"`
- **THEN** the translated Chat Completions `finish_reason` SHALL be `length`
- **AND** the gateway SHALL NOT attempt to distinguish `length` from `content_filter` or `stop_sequence` (the forward map is many-to-one; sub-reason distinguishability is deferred to v2 via a future `incomplete_details` field)

#### Scenario: reverse Responses→CC preserves tool_calls when tool calls present
- **WHEN** a Responses-style response has `status: "completed"` and `function_call` output items
- **THEN** the translated Chat Completions `finish_reason` SHALL be `tool_calls`

#### Scenario: unknown finish_reason falls back to completed
- **WHEN** the upstream Chat Completions response carries a `finish_reason` not in the enumeration table
- **THEN** the Responses-style output `status` SHALL be `completed`
- **AND** the gateway SHALL NOT raise an error

### Requirement: tool_choice SHALL be threaded through TranslationOptions, not hardcoded
The Responses output translator SHALL accept the client's requested `tool_choice` through a `TranslationOptions` field and SHALL emit it in the Responses-style output, rather than hardcoding `"auto"`/`"none"`. When the option is absent, the translator SHALL fall back to the prior hardcoded behavior so unthreaded callers are unaffected. The `ResponsesStyleResponse.tool_choice` field SHALL be typed as `ResponsesToolChoice` (the request-side union: string variants plus the `{ type: "function"; name }` object form), so the threaded named-function variant serializes as an object rather than being coerced to a string; the OpenAI Responses API is the authority for this string-or-object output shape.

#### Scenario: required tool_choice is reflected in the output
- **WHEN** the client `/responses` request specified `tool_choice: "required"` and `options.tool_choice` is threaded
- **THEN** the Responses-style output `tool_choice` SHALL be `"required"`

#### Scenario: named-function tool_choice is reflected in the output as an object
- **WHEN** the client `/responses` request specified `tool_choice: { type: "function", name: "lookup" }` and `options.tool_choice` is threaded
- **THEN** the Responses-style output `tool_choice` SHALL be the object `{ type: "function", name: "lookup" }`
- **AND** SHALL NOT be coerced to a string

#### Scenario: fallback when tool_choice option is absent
- **WHEN** the response translator is invoked without `options.tool_choice`
- **THEN** the output `tool_choice` SHALL be `"auto"` if tool calls are present, otherwise `"none"`

### Requirement: Anthropic thinking blocks SHALL be logged and dropped, not silently skipped
When the Anthropic→Chat Completions stream translator encounters a `thinking` content-block delta, the gateway SHALL emit a `log.warn` at most once per stream and SHALL drop the delta (it has no Chat Completions representation). The translator SHALL NOT raise an error.

#### Scenario: thinking delta is dropped with a single warning
- **WHEN** an Anthropic upstream stream emits one or more `thinking` deltas
- **THEN** the gateway SHALL emit exactly one `log.warn` for that stream
- **AND** SHALL NOT include the thinking content in the translated Chat Completions stream
- **AND** SHALL continue translating subsequent text and tool deltas normally

#### Scenario: non-thinking stream produces no thinking warning
- **WHEN** an Anthropic upstream stream contains no `thinking` deltas
- **THEN** the gateway SHALL NOT emit a thinking-drop warning

### Requirement: Remote CC image URLs SHALL pass through to Anthropic-native models
The Chat Completions → Anthropic Messages reverse translator SHALL accept `https://` and `http://` image URLs by emitting an Anthropic `url` image source, rather than rejecting every non-`data:` URL with HTTP 400. Malformed non-URL strings SHALL be rejected with HTTP 400. The `data:` URL path SHALL remain unchanged.

#### Scenario: https image URL passes through to Anthropic
- **WHEN** a Chat Completions request includes an `image_url` part with an `https://` URL and the target upstream is Anthropic-native
- **THEN** the translated Anthropic request SHALL contain an image block with `{ type: "image", source: { type: "url", url } }`
- **AND** the gateway SHALL NOT return HTTP 400 for the URL

#### Scenario: data URL still maps to base64
- **WHEN** a Chat Completions request includes an `image_url` part with a `data:` URL and the target upstream is Anthropic-native
- **THEN** the translated Anthropic request SHALL contain an image block with a `base64` source, as before this change

#### Scenario: malformed image string is rejected
- **WHEN** a Chat Completions request includes an `image_url` part whose value is neither a valid `data:`, `http:`, nor `https:` URL
- **THEN** the gateway SHALL return HTTP 400 with a clear error identifying the malformed image URL

#### Scenario: url source round-trips to a CC image_url
- **WHEN** an Anthropic-native response or reverse path carries an image block with a `url` source
- **THEN** the forward Anthropic→CC translator SHALL emit an `image_url` content part carrying the same URL

## MODIFIED Requirements

### Requirement: /responses requests SHALL translate to internal Chat Completions requests
The gateway SHALL translate `/responses` request payloads into internal Chat Completions request shape before upstream dispatch. **Modification:** the translator SHALL additionally detect `reasoning`, `include`, and `store` and apply the per-field resolution (reject `reasoning`/`include` with 400; log-and-drop `store`) when the target upstream surface is `chat-completions`, threading the target surface via an options parameter.

#### Scenario: Responses input maps to chat message list
- **WHEN** `/responses` request includes supported `input` or `instructions`
- **THEN** the gateway SHALL construct equivalent Chat Completions `messages`

#### Scenario: Responses tool fields map to chat tool fields
- **WHEN** `/responses` request includes supported `tools` and `tool_choice`
- **THEN** the gateway SHALL map those fields to Chat Completions-compatible tool schema

#### Scenario: reasoning on a chat-completions-native model is rejected
- **WHEN** `/responses` request includes `reasoning` and targets a `chat-completions`-native upstream
- **THEN** the gateway SHALL return HTTP 400 identifying `reasoning` as unsupported on the pivot path

### Requirement: Upstream Chat Completions responses SHALL translate back to Anthropic message format
The gateway SHALL map Chat Completions non-stream responses and stream deltas into Anthropic-compatible message payloads and events. **Modification:** the Anthropic↔Chat Completions reverse translator SHALL accept remote (`http`/`https`) image URLs by emitting an Anthropic `url` source, and the Anthropic→CC stream translator SHALL log-once and drop `thinking` deltas rather than silently skipping them.

#### Scenario: Non-stream response maps stop reason and usage
- **WHEN** upstream returns a non-stream Chat Completions response
- **THEN** the gateway SHALL return Anthropic `stop_reason` and usage fields consistent with mapped finish reason and token usage

#### Scenario: Remote image URL passes through to Anthropic
- **WHEN** the Chat Completions request carries an `https://` image URL destined for an Anthropic-native upstream
- **THEN** the gateway SHALL emit an Anthropic `url` image source and SHALL NOT return 400

#### Scenario: thinking deltas are logged and dropped
- **WHEN** an Anthropic upstream stream emits `thinking` deltas toward a Chat Completions client
- **THEN** the gateway SHALL emit one `log.warn` and drop the deltas without error
