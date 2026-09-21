## Purpose

Define the direct Responses↔Anthropic cross-family translator pairs: the four `(client surface × model upstreamSurface)` cells where neither side is Chat Completions are routed through a direct, composed translator (through Chat Completions as an internal intermediate only) feeding the model's declared native upstream transport, replacing the v1 Chat-Completions pivot fallback for those four cells. Covers the composed translator pairs, the `translatorsFor` dispatch wiring, the narrowing of the `resolveClientSurface` pivot fallback, and the v2 migration marker (the `x-pivot-fallback` header and `log.warn` going quiet for those pairs).

### Relationship to the v1 `upstream-surface` capability

The v1 capability (`openspec/changes/upstream-surface/specs/upstream-surface/spec.md`) shipped the diagonal, the two Chat-Completions-native cross-surface pairs, and a pivot fallback for the four cross-family pairs. This change **supersedes** the v1 "Deferred cross-family pair falls back to pivot without error" and "Cross-family pivot fallback is silent in v1" scenarios **for the four cells that now have direct translators only** (Responses-client↔Anthropic-native-upstream and Anthropic-client↔Responses-native-upstream, bidirectional). It does **not** re-litigate the v1 pivot contract for the diagonal, the CC-native pairs, or the pivot-fallback safety net for any future pair without a direct translator. The v1 "Cross-family pivot fallback is silent in v1" requirement is superseded by the "pivot fallback goes quiet for the four cross-family pairs" requirement below.

## ADDED Requirements

### Requirement: The four cross-family pairs SHALL route through a direct composed translator
For the four cross-family `(client surface × model upstreamSurface)` cells where neither side is Chat Completions — Responses-client↔Anthropic-native-upstream and Anthropic-client↔Responses-native-upstream, bidirectional — the gateway SHALL route through a direct translator composed of the existing CC↔Responses and CC↔Anthropic translators (through Chat Completions as an internal intermediate only), feeding the model's declared native upstream transport. The gateway SHALL NOT fall back to the Chat-Completions pivot path for those four cells.

#### Scenario: Responses-client to Anthropic-native model uses a direct translator and a MessagesClient
- **WHEN** a `/v1/responses` request targets a model with `upstreamSurface: "anthropic-messages"` on the direct-model branch
- **THEN** the gateway SHALL translate the Responses request to an Anthropic request through the composed translator (Responses → CC → Anthropic)
- **AND** SHALL select a `MessagesClient` (the model's declared native surface)
- **AND** SHALL NOT select a `ChatCompletionsClient` for the upstream call

#### Scenario: Anthropic-client to Responses-native model uses a direct translator and a ResponsesClient
- **WHEN** a `/v1/messages` request targets a model with `upstreamSurface: "responses"` on the direct-model branch
- **THEN** the gateway SHALL translate the Anthropic request to a Responses request through the composed translator (Anthropic → CC → Responses)
- **AND** SHALL select a `ResponsesClient` (the model's declared native surface)
- **AND** SHALL NOT select a `ChatCompletionsClient` for the upstream call

#### Scenario: The upstream call speaks the model's declared native surface
- **WHEN** any cross-family request is sent upstream
- **THEN** the upstream transport SHALL send a request in the model's declared `upstreamSurface` wire format (Anthropic Messages for `anthropic-messages`, Responses for `responses`)
- **AND** SHALL NOT send a Chat-Completions-shaped request to a model whose declared surface is not `chat-completions`

### Requirement: The cross-family translators SHALL compose the existing CC-mediated translators
The cross-family translator pairs SHALL be composed from the existing CC↔Responses and CC↔Anthropic request, response, and stream translators, with Chat Completions as an internal intermediate only. The composition SHALL NOT introduce a new parallel Responses↔Anthropic field mapping. The request leg SHALL be the two-step `surface→CC→native` chain; the response and stream legs SHALL be the two-step `native→CC→surface` chain.

#### Scenario: Response leg composes native→CC→surface
- **WHEN** a cross-family non-streaming request receives an upstream response in the model's native surface
- **THEN** the gateway SHALL translate the native response to Chat Completions and then to the client's surface
- **AND** SHALL return the client-surface-shaped response

#### Scenario: Stream leg composes native→CC→surface
- **WHEN** a cross-family streaming request receives an upstream SSE stream in the model's native surface
- **THEN** the gateway SHALL translate the native stream to Chat-Completions-shaped SSE frames and then to the client-surface SSE frames
- **AND** SHALL emit the client-surface SSE frames in order without buffering the entire stream

#### Scenario: Request-translation errors surface as HTTP 400
- **WHEN** a cross-family request body cannot be translated in either leg of the two-step `requestToCanonical` composition (e.g. a malformed message or tool field in the surface→CC leg or the CC→native leg)
- **THEN** the gateway SHALL return HTTP 400 with the field-translation error message (a `TranslatorFieldError` mapped to `RouteError(400, message, { field })`; any other `Error` mapped to `RouteError(400, message)`; an existing `RouteError` re-thrown as-is)
- **AND** SHALL NOT invoke the native upstream transport (the throw occurs inside `requestToCanonical`, which the pipeline runs before `getClient` selects the native transport — the guarantee holds by throw-before-`getClient` ordering, not a runtime check)
- **AND** the entire two-leg composition SHALL be inside a single `try/catch` (a partial first-leg return SHALL NOT feed the second leg outside the `try`)

### Requirement: The resolveClientSurface pivot fallback SHALL be narrowed to the four cross-family cells
The `resolveClientSurface` hook SHALL NOT rewrite the model's `upstreamSurface` to `"chat-completions"` for the four cross-family cells that now have direct translators. The `responsesSurface` instance hook SHALL be removed (not reduced to identity), and the `anthropicSurface` instance hook SHALL be removed. The optional `Surface.resolveClientSurface?` hook SHALL remain on the `Surface` interface (the seam for a future fourth surface), and the call site's optional chaining (`surface.resolveClientSurface?.(...) ?? selectedModel.upstreamSurface`) SHALL keep an `undefined` instance hook safe. The pivot-fallback override site, the `log.warn`, and the `x-pivot-fallback` response header SHALL remain in `request-pipeline.ts` as the safety net for any future pair without a direct translator, but SHALL NOT fire for the four cross-family cells.

#### Scenario: The x-pivot-fallback header is absent on a cross-family direct path
- **WHEN** a `/v1/responses` request targets a model with `upstreamSurface: "anthropic-messages"` (or a `/v1/messages` request targets `upstreamSurface: "responses"`)
- **THEN** the gateway SHALL NOT set the `x-pivot-fallback` response header
- **AND** SHALL NOT emit a `Cross-family pivot fallback taken` log line

#### Scenario: The pivot-fallback override site remains for future pairs
- **WHEN** a `Surface` strategy declares a `resolveClientSurface` that rewrites a future `upstreamSurface` value to `"chat-completions"` (a pair without a direct translator)
- **THEN** the gateway SHALL emit the `log.warn` and set `x-pivot-fallback: true` as in v1
- **AND** the fallback path SHALL remain reachable (dead code for the current three-surface matrix, live for a future fourth surface)

### Requirement: The native transport selection SHALL use the model's declared upstreamSurface for cross-family pairs
For the four cross-family cells, `getClient` SHALL select the native transport keyed by the model's declared `upstreamSurface` (unchanged by `resolveClientSurface`), so the surface segment of the cache key (`${baseUrl}::${apiKey}::${upstreamSurface}`) matches the model's declared native surface.

#### Scenario: A cross-family call selects a MessagesClient from the native cache slot
- **WHEN** a Responses-client cross-family call targets an `anthropic-messages`-native model
- **THEN** the gateway SHALL resolve a cached `MessagesClient` keyed by the model's declared `anthropic-messages` surface
- **AND** SHALL NOT resolve a `ChatCompletionsClient` from the `chat-completions` cache slot

### Requirement: Cross-family translator parity SHALL hold for the composed pairs
The composed cross-family translators SHALL preserve the field semantics of the two underlying CC-mediated translators: a round-trip through the cross-family pair SHALL be field-equivalent to the v1 pivot path for fields both paths map, and SHALL NOT drop fields the v1 path preserved (text content, tool calls, finish/stop reasons, usage). Field-level parity tests SHALL cover request, response, and stream for both cross-family directions.

#### Scenario: A cross-family text request round-trips field-faithfully
- **WHEN** a `/v1/responses` request with a text prompt is sent to an `anthropic-messages`-native model (Responses-client → Anthropic-native)
- **THEN** the returned Responses response SHALL carry the assistant text from the upstream Anthropic response
- **AND** the `model` field SHALL be the public model name

#### Scenario: A cross-family tool-call round-trips field-faithfully
- **WHEN** a cross-family request carrying a tool-call round-trips through the composed translator
- **THEN** the tool call id, name, and arguments SHALL be preserved on both the request and response legs
- **AND** the finish/stop reason SHALL map correctly through the two-leg chain

#### Scenario: A cross-family stream preserves event ordering and usage
- **WHEN** a cross-family streaming request is processed
- **THEN** the emitted client-surface SSE frames SHALL preserve the upstream event ordering (modulo the two-leg translation)
- **AND** the usage record SHALL be captured from the composed stream translator
- **AND** the stream adapter SHALL fire the usage callback exactly once (the client-surface leg's `getUsage` is the single source; the upstream-native leg's `getUsage` SHALL NOT also be queried, to avoid double-counting the same usage value)

### Requirement: Backward compatibility SHALL be preserved for non-cross-family cells
After this change, the diagonal (passthrough) cells, the two Chat-Completions-native cross-surface pairs, and all `chat-completions`-defaulted models SHALL behave identically to the v1 capability: same transport selection, same translators, same error rendering, same streaming and disconnect behavior. The narrowing SHALL NOT affect any cell other than the four cross-family cells.

#### Scenario: The diagonal and CC-native pairs are unchanged
- **WHEN** a request targets a model whose `upstreamSurface` equals the client surface (diagonal) or whose pair includes Chat Completions (CC-native)
- **THEN** the gateway SHALL route exactly as in v1 (passthrough or CC-native cross-surface)
- **AND** SHALL NOT select a cross-family composed translator

#### Scenario: A chat-completions-defaulted model is unaffected
- **WHEN** a model with the default `upstreamSurface: "chat-completions"` is invoked on any of the three endpoints
- **THEN** the gateway SHALL route through the Chat-Completions transport and pivot translators exactly as before this change
- **AND** SHALL NOT set the `x-pivot-fallback` header (no cross-family pair is involved)

#### Scenario: The e2e matrix succeeds for cross-family-configured models
- **WHEN** the prompts `Hi` and `List all files in the current directory` are sent to a Responses-native model via `/v1/messages` and to an Anthropic-native model via `/v1/responses` (the two cross-family client directions)
- **THEN** all four requests SHALL succeed without falling back to the pivot
- **AND** the responses SHALL be well-formed in the client surface's wire format
