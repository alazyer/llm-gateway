## Purpose
Define the gateway's native upstream transport selection by surface: each configured model declares the wire protocol it speaks natively (`upstreamSurface`), and the gateway selects a native upstream transport matching that surface, translating only when the client's surface and the model's upstream surface differ. Covers the generalized transport interface, the three native clients, the surface-keyed client cache, the passthrough / cross-surface / silent-pivot-fallback translation matrix, the `Surface` strategy pipeline, the Anthropic 406 streaming-fallback gating, and the web surface selector.

## ADDED Requirements

### Requirement: The gateway SHALL model an upstream surface as a per-model property
The gateway SHALL treat an upstream surface as a property of a model — the wire protocol the model speaks natively — distinct from the client-facing surface. The `upstreamSurface` field SHALL be one of `chat-completions`, `responses`, or `anthropic-messages`, and SHALL default to `chat-completions` when unset or unrecognized so that pre-feature deployments behave unchanged.

#### Scenario: Default upstream surface is chat-completions
- **WHEN** a model is configured without an `upstream_surface` value
- **THEN** the gateway SHALL resolve its `upstreamSurface` to `chat-completions`
- **AND** SHALL route it through the Chat Completions transport and pivot translators as before this feature

#### Scenario: Unrecognized upstream surface falls back to chat-completions
- **WHEN** a model is configured with an `upstream_surface` value that is not one of the three known enum values
- **THEN** the gateway SHALL normalize it to `chat-completions` rather than reject the config

#### Scenario: Web selector defaults a new model to chat-completions
- **WHEN** a new model is created through the web model edit form
- **THEN** the form SHALL initialize the "Upstream Surface" selector to `chat-completions`
- **AND** SHALL offer exactly the three values `chat-completions`, `responses`, `anthropic-messages`

### Requirement: Each native transport SHALL speak its surface's wire format via its SDK
The gateway SHALL provide one native upstream transport per surface — `ChatCompletionsClient` (OpenAI SDK, `chat.completions.create()`), `ResponsesClient` (OpenAI SDK, `responses.create()`), `MessagesClient` (Anthropic SDK, `messages.create()` / `stream()`) — each implementing the shared `UpstreamTransport<P_Req, P_Resp>` interface and speaking its own wire format on the upstream fetch. No native transport SHALL translate to or through the Chat Completions pivot internally.

#### Scenario: Chat Completions client stays on the OpenAI SDK
- **WHEN** a model with `upstreamSurface: "chat-completions"` is invoked
- **THEN** the gateway SHALL reach it via `ChatCompletionsClient` using `client.chat.completions.create()` (not raw `fetch`)

#### Scenario: Responses-native model uses Responses transport
- **WHEN** a model with `upstreamSurface: "responses"` is invoked on the direct-model branch
- **THEN** the gateway SHALL select `ResponsesClient` and SHALL call `${baseUrl}/responses` via `client.responses.create()`
- **AND** SHALL forward the Responses request body without translating it to Chat Completions

#### Scenario: Anthropic-messages-native model uses Messages transport
- **WHEN** a model with `upstreamSurface: "anthropic-messages"` is invoked on the direct-model branch
- **THEN** the gateway SHALL select `MessagesClient` and SHALL call `${baseUrl}/v1/messages` via `client.messages.create()` / `stream()`
- **AND** SHALL forward the Anthropic request body without translating it to Chat Completions

### Requirement: Native transports SHALL map SDK errors to the shared error hierarchy
Each native transport SHALL map the SDK's `APIError` to `UpstreamHttpError` (preserving the upstream status code) and `APIConnectionTimeoutError` to `UpstreamTimeoutError` (HTTP 504), and SHALL inject the gateway request id as an `X-Request-ID` header on the upstream call.

#### Scenario: Upstream errors surface in the client surface's error format
- **WHEN** a native transport receives a non-success upstream HTTP response
- **THEN** the transport SHALL raise `UpstreamHttpError` carrying the upstream status code
- **AND** the pipeline SHALL render it in the requesting client surface's error format via `sendRouteError`

#### Scenario: Upstream timeout surfaces as 504
- **WHEN** a native transport's per-call timeout fires on the initial fetch
- **THEN** the transport SHALL raise `UpstreamTimeoutError` (a 504 `UpstreamHttpError`) with the stable label `"Upstream Timeout"`
- **AND** the pipeline SHALL render it as HTTP 504 without matching the connection-failure string gate

### Requirement: The client cache SHALL be keyed by baseUrl, apiKey, and upstream surface
The gateway SHALL cache native transports in a single cache keyed by `${baseUrl}::${apiKey}::${upstreamSurface}` so that a provider serving multiple surfaces under one `baseUrl::apiKey` tuple yields distinct cached transports. Per-call timeout and retry settings SHALL be applied via a per-call wrapper and SHALL NOT be folded into the cache key.

#### Scenario: Same provider, two surfaces yields two cached transports
- **WHEN** a single `baseUrl::apiKey` tuple serves both Chat Completions and Anthropic Messages endpoints
- **THEN** the gateway SHALL maintain two distinct cached transports for that tuple (no cross-surface collision)

#### Scenario: Cached client is not pinned to a stale timeout
- **WHEN** two calls to the same `baseUrl::apiKey` model specify different per-call timeouts
- **THEN** both calls SHALL resolve against the same cached transport instance
- **AND** each call SHALL apply its own timeout via the per-call wrapper, not a cache miss

### Requirement: Matching surfaces SHALL passthrough without a pivot hop
When the client's surface equals the model's `upstreamSurface`, the gateway SHALL bypass the Chat Completions pivot: the request side SHALL be parse → swap `model` → forward the native body, and the response/stream side SHALL be returned byte-for-byte (forward the upstream object/stream unchanged).

#### Scenario: /v1/responses to a responses-native model is passthrough
- **WHEN** a `/v1/responses` request targets a model with `upstreamSurface: "responses"`
- **THEN** the gateway SHALL forward the parsed Responses body (with only `model` swapped) to the `ResponsesClient`
- **AND** SHALL return the upstream Responses response/stream unchanged

#### Scenario: /v1/messages to an anthropic-messages-native model is passthrough
- **WHEN** a `/v1/messages` request targets a model with `upstreamSurface: "anthropic-messages"`
- **THEN** the gateway SHALL forward the parsed Anthropic body (with only `model` swapped) to the `MessagesClient`
- **AND** SHALL return the upstream Anthropic response/stream unchanged

#### Scenario: /v1/chat/completions to a chat-completions model is passthrough
- **WHEN** a `/v1/chat/completions` request targets a model with `upstreamSurface: "chat-completions"`
- **THEN** the gateway SHALL forward the parsed Chat Completions body (with only `model` swapped) to the `ChatCompletionsClient`
- **AND** SHALL return the upstream Chat Completions response/stream unchanged

#### Scenario: Streaming passthrough preserves upstream event sequence
- **WHEN** a passthrough request is streamed
- **THEN** the gateway SHALL forward upstream SSE events in their original order without re-encoding or buffering them through a pivot translator

#### Scenario: Passthrough request side is parse-swap-reserialize, not raw bytes
- **WHEN** the gateway passes a request through on the diagonal
- **THEN** the request side SHALL be parsed, have its `model` field swapped, and be reserialized
- **AND** unknown fields SHALL be preserved only where the surface schema `.passthrough()` permits them

### Requirement: Mismatched surfaces SHALL translate through the native surface
When the client surface and the model's `upstreamSurface` differ and at least one side is Chat Completions (v1 MUST-ship native pairs), the gateway SHALL translate through the non-CC side's native surface — the native transport speaks that surface, with no pivot hop when the client is Chat Completions and the model is Responses- or Anthropic-native.

#### Scenario: chat-completions client to responses-native model translates through native surface
- **WHEN** a `/v1/chat/completions` request targets a model with `upstreamSurface: "responses"`
- **THEN** the gateway SHALL translate the CC request to a Responses request and SHALL use a `ResponsesClient` (no pivot hop)

#### Scenario: chat-completions client to anthropic-messages-native model translates through native surface
- **WHEN** a `/v1/chat/completions` request targets a model with `upstreamSurface: "anthropic-messages"`
- **THEN** the gateway SHALL translate the CC request to an Anthropic request and SHALL use a `MessagesClient` (no pivot hop)

#### Scenario: responses client to chat-completions-native model translates through the pivot
- **WHEN** a `/v1/responses` request targets a model with `upstreamSurface: "chat-completions"`
- **THEN** the gateway SHALL translate the Responses request to Chat Completions, use a `ChatCompletionsClient`, and translate the CC response/stream back to Responses

#### Scenario: anthropic client to chat-completions-native model translates through the pivot
- **WHEN** a `/v1/messages` request targets a model with `upstreamSurface: "chat-completions"`
- **THEN** the gateway SHALL translate the Anthropic request to Chat Completions, use a `ChatCompletionsClient`, and translate the CC response/stream back to Anthropic

### Requirement: Deferred cross-family pair falls back to pivot without error
For the four cross-family pairs where neither the client surface nor the model's `upstreamSurface` is Chat Completions, the gateway SHALL fall back to the Chat-Completions pivot path — both the translators AND the native transport SHALL be Chat-Completions-shaped — rather than error.

#### Scenario: responses client to anthropic-messages-native model falls back to pivot
- **WHEN** a `/v1/responses` request targets a model with `upstreamSurface: "anthropic-messages"`
- **THEN** the gateway SHALL translate via the Chat Completions pivot translators and SHALL use a `ChatCompletionsClient`
- **AND** SHALL NOT raise an error for the missing direct Responses↔Anthropic translator

#### Scenario: anthropic client to responses-native model falls back to pivot
- **WHEN** a `/v1/messages` request targets a model with `upstreamSurface: "responses"`
- **THEN** the gateway SHALL translate via the Chat Completions pivot translators and SHALL use a `ChatCompletionsClient`
- **AND** SHALL NOT raise an error for the missing direct Anthropic↔Responses translator

### Requirement: Cross-family pivot fallback is silent in v1
The v1 cross-family pivot fallback SHALL be silent: the gateway SHALL NOT emit a log, metric, or response header signaling that a native path was skipped. (A follow-up task adds observability — see the change `tasks.md` §9.)

#### Scenario: No fallback signal is emitted in v1
- **WHEN** the silent cross-family pivot fallback is taken
- **THEN** the gateway SHALL NOT set an `x-pivot-fallback` response header
- **AND** SHALL NOT emit a log line identifying the fallback path as a pivot fallback

### Requirement: Anthropic 406 streaming fallback SHALL be gated by upstream surface
The Anthropic-surface 406 streaming fallback (retry non-stream and synthesize an Anthropic SSE stream when the upstream rejects the streaming `Accept` header with HTTP 406) SHALL apply only when the model's resolved `upstreamSurface` is `chat-completions`. For an `anthropic-messages`-native model, a 406 SHALL be surfaced as a genuine upstream error without fallback.

#### Scenario: 406 triggers non-stream fallback for a chat-completions-native Anthropic model
- **WHEN** a streaming `/v1/messages` request to a model with `upstreamSurface: "chat-completions"` receives HTTP 406
- **THEN** the gateway SHALL retry non-stream through the Chat Completions transport
- **AND** SHALL synthesize a full Anthropic SSE stream from the response

#### Scenario: 406 surfaces as error for an anthropic-messages-native model
- **WHEN** a streaming `/v1/messages` request to a model with `upstreamSurface: "anthropic-messages"` receives HTTP 406
- **THEN** the gateway SHALL surface the 406 as a genuine upstream error
- **AND** SHALL NOT invoke the 406 streaming-fallback hook

### Requirement: Copilot-proxy and chain paths SHALL be unaffected
The Copilot-proxy branch and the chain branch SHALL always speak the Chat Completions pivot on input and SHALL receive a Chat-Completions transport regardless of a model's `upstreamSurface`; only the direct-model branch SHALL select a non-CC native transport.

#### Scenario: Copilot-proxy path uses the chat-completions translator
- **WHEN** a request resolves to a Copilot-proxy model
- **THEN** the gateway SHALL use the `"chat-completions"` translator entry and a Chat-Completions-shaped transport

#### Scenario: Chain path uses the chat-completions translator
- **WHEN** a request resolves to a model chain
- **THEN** the gateway SHALL use the `"chat-completions"` translator entry for the inter-member handoff
- **AND** a chain member's direct upstream call SHALL respect the member's own `upstreamSurface` (defaulting to `chat-completions`)

### Requirement: Capability gating SHALL apply before transport selection
The `supportsStreaming` and `supportsTools` capability gates SHALL run on the direct-model branch BEFORE the native transport is selected via `upstreamSurface`, so a non-streaming or non-tool native model is rejected with HTTP 400 before any native transport is constructed.

#### Scenario: Non-streaming responses-native model rejects stream request
- **WHEN** a streaming request targets a `responses`-native model with `supportsStreaming: false`
- **THEN** the gateway SHALL return HTTP 400 before constructing a `ResponsesClient`

#### Scenario: Non-tool anthropic-messages-native model rejects tool request
- **WHEN** a request with tools targets an `anthropic-messages`-native model with `supportsTools: false`
- **THEN** the gateway SHALL return HTTP 400 before constructing a `MessagesClient`

### Requirement: unknown_field_mode still applies on passthrough
The Responses-only `unknown_field_mode` policy SHALL operate on the inbound body independent of `upstreamSurface`, including on a passthrough `/v1/responses` request to a `responses`-native model. In `enforce` mode, unknown top-level fields SHALL be rejected with HTTP 400 before the native transport is called.

#### Scenario: Enforce rejects unknown fields on a passthrough /v1/responses request
- **WHEN** a `/v1/responses` request with unknown top-level fields targets a `responses`-native model configured with `unknownFieldMode: "enforce"`
- **THEN** the gateway SHALL return HTTP 400 listing the unknown fields before invoking the `ResponsesClient`

### Requirement: Backward compatibility SHALL be preserved for chat-completions models
After this change, all models whose `upstreamSurface` resolves to `chat-completions` (the default) SHALL behave identically to before the feature: same transport, same pivot translators, same error rendering, same streaming and disconnect behavior.

#### Scenario: Existing chat-completions route/translation/resilience suite passes unchanged
- **WHEN** the existing route, translation, and resilience test suite is run against `chat-completions`-defaulted models
- **THEN** every test SHALL pass without modification

#### Scenario: E2E matrix succeeds against a chat-completions config
- **WHEN** the prompts `Hi` and `List all files in the current directory` are sent to all three endpoints (`/v1/responses`, `/v1/messages`, `/v1/chat/completions`) on a `chat-completions` config
- **THEN** all six requests SHALL succeed
