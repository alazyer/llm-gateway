# Tasks — Upstream Surface

Derived from `specs/upstream-surface/spec.md`. Ordered by dependency; each task cites the requirement(s) it satisfies.

## 1. Generalize the upstream transport interface

- [ ] 1.1 Introduce an `UpstreamTransport` interface in `src/upstream/` parameterized by the surface's native request/response/stream types, exposing `createCompletion(request, requestId?, options?)` and `createCompletionStream(request, requestId?, options?)`. Share `PerRequestOptions`, `UpstreamHttpError`, `UpstreamTimeoutError`, and `createSseReadableStream` across all three clients. *(Satisfies: "select a native upstream transport by surface")*
- [ ] 1.2 Refactor `ChatCompletionsClient` to implement the generalized `UpstreamTransport` for the `chat-completions` surface (behavior-preserving; existing tests are the acceptance gate). *(Satisfies: "select a native upstream transport by surface", backward compat)*

## 2. Add native upstream clients

- [ ] 2.1 Implement `ResponsesClient` (`src/upstream/responses-client.ts`) via the **OpenAI SDK** (`new OpenAI({ baseURL, apiKey })`, `client.responses.create()`), calling `${baseUrl}/responses`. Inject `X-Request-Id`, map `APIError`→`UpstreamHttpError` and `APIConnectionTimeoutError`→`UpstreamTimeoutError`, reuse `createSseReadableStream` for streaming. *(Satisfies: "responses-native model uses Responses transport", "Each native transport SHALL speak its surface's wire format via its SDK")*
- [ ] 2.2 Implement `MessagesClient` (`src/upstream/messages-client.ts`) via the **Anthropic SDK** (`new Anthropic({ baseURL, apiKey })`, `client.messages.create()` / `stream()`), calling `${baseUrl}/v1/messages`. Same error-mapping and watchdog reuse as 2.1. *(Satisfies: "anthropic-messages-native model uses Messages transport", "Each native transport SHALL speak its surface's wire format via its SDK")*
- [ ] 2.3 Confirm `ChatCompletionsClient` stays on the OpenAI SDK (`client.chat.completions.create()`); it does NOT migrate to raw `fetch`. *(Satisfies: "ChatCompletionsClient mechanism unchanged")*
- [ ] 2.4 Add unit tests per client covering non-stream, stream, HTTP error, and timeout paths. *(Satisfies: "Upstream errors SHALL surface in the client surface's error format", "Native transports map SDK errors to the shared error hierarchy")*

## 3. Extend the client cache and dispatch

- [ ] 3.1 Generalize `getClient` in `src/routes/responses.ts` from `(model) => ChatCompletionsTransport` to `(model) => UpstreamTransport`, with cache key `${baseUrl}::${apiKey}::${upstreamSurface}`. Preserve `withPerCallSettings`. *(Satisfies: "client cache SHALL be keyed by baseUrl, apiKey, and upstream surface")*
- [ ] 3.2 Update `PipelineContext.getClient` type signature in `src/routes/request-pipeline.ts`; confirm the Copilot-proxy and chain branches still receive a Chat-Completions transport (they speak pivot). *(Satisfies: "Copilot-proxy and chain paths SHALL be unaffected", "chain member direct call respects its own surface")*
- [ ] 3.3 Update the direct-model branch to rely on `selectedModel.upstreamSurface` (already passed to `translatorsFor`) so the native transport is selected; no behavior change for `chat-completions` models. *(Satisfies: "matching surfaces SHALL passthrough", backward compat)*

## 4. Wire the passthrough (diagonal) translators

- [x] 4.1 In the `responsesSurface`, make the `translatorsFor("responses")` entry identity translators (passthrough: swap `model`, forward parsed Responses body, return upstream Responses response/stream as-is). *(Satisfies: "/v1/responses to a responses-native model is passthrough")*
- [x] 4.2 In the `anthropicSurface`, make the `translatorsFor("anthropic-messages")` entry identity translators (passthrough). *(Satisfies: "/v1/messages to an anthropic-messages-native model is passthrough")*
- [x] 4.3 Confirm `chatCompletionsSurface.translatorsFor("chat-completions")` remains passthrough (already identity). *(Satisfies: "/v1/chat/completions to a chat-completions model is passthrough")*
- [x] 4.4 Add integration tests asserting response-side byte-for-byte passthrough (no pivot hop) for each diagonal pair, streaming and non-streaming; assert the request side is parse-swap-reserialize (unknown fields preserved only where the surface schema `.passthrough()`es them). *(Satisfies: "streaming passthrough preserves upstream event sequence", "Passthrough request side is parse-swap-reserialize, not raw bytes")*
- [x] 4.5 Gate the `onStream406` invocation at the pipeline direct-model call site (`request-pipeline.ts`) on `selectedModel.upstreamSurface === "chat-completions"`; the hook itself is unchanged. Add tests: 406→fallback for a `chat-completions`-native Anthropic model; 406→error for an `anthropic-messages`-native model. *(Satisfies: "Anthropic 406 streaming fallback SHALL be gated by upstream surface")*

## 5. Add cross-surface translators (v1 MUST-ship native pairs)

- [x] 5.1 Add the Chat-Completions ↔ Anthropic-Messages reverse translators in `src/translation/anthropic/` (CC request → Anthropic request; Anthropic response/stream → CC response/stream), reusing the existing Anthropic↔CC logic. Wire as the `anthropic-messages` entry on `chatCompletionsSurface` and the `chat-completions` entry on `anthropicSurface`. *(Satisfies: "chat-completions client to anthropic-messages-native model translates through native surface")*
- [x] 5.2 Add the Chat-Completions ↔ Responses reverse translators in `src/translation/`, reusing the existing Responses↔CC logic. Wire as the `responses` entry on `chatCompletionsSurface` and the `chat-completions` entry on `responsesSurface`. *(Satisfies: "chat-completions client to responses-native model translates through native surface")*
- [x] 5.3 For the four remaining cross-family pairs (Responses-client↔anthropic-messages-upstream, anthropic-messages-client↔responses-upstream), wire `translatorsFor` to fall back to the Chat-Completions pivot path. The fallback SHALL be silent in v1 — no log/metric/response-header signal that a native path was skipped. *(Satisfies: "deferred cross-family pair falls back to pivot without error", "Cross-family pivot fallback is silent in v1")*
- [x] 5.4 Add tests asserting field-level parity for the v1 native pairs and no-regression (silent pivot fallback) for the deferred pairs; assert no fallback signal is emitted. *(Satisfies: "mismatched surfaces SHALL translate through the native surface", "Cross-family pivot fallback is silent in v1")*

## 6. Web UI selector

- [ ] 6.1 Add `upstream_surface` to `editForm` in `packages/web/pages/models/[name].vue` (default `"chat-completions"`) and a `USelect` "Upstream Surface" field with items `["chat-completions", "responses", "anthropic-messages"]`. *(Satisfies: "edit form shows surface selector", "new model defaults to chat-completions surface")*
- [ ] 6.2 Update `populateForm` to read `source.upstream_surface` (fallback `"chat-completions"`); keep the read-only provenance display in the runtime card. *(Satisfies: "edit form shows surface selector with current value")*
- [ ] 6.3 Ensure `packages/web/composables/useGatewayApi.ts` create/update model payloads send the `upstream_surface` value; verify the backend admin Zod schema already accepts it (no backend change). *(Satisfies: "surface change persists through the update API", "invalid surface value rejected by the form")*
- [ ] 6.4 Add a web test asserting the selector offers exactly the three enum values and submits the selected value. *(Satisfies: "invalid surface value rejected by the form")*

## 7. Capability gating and edge cases

- [ ] 7.1 Verify `supportsStreaming` / `supportsTools` gating runs before native transport selection for all three surfaces; add tests for a `responses`- and `anthropic-messages`-native model that is non-streaming / non-tool. *(Satisfies: "capability gating SHALL apply before transport selection")*
- [ ] 7.2 Verify the Responses-only `unknown_field_mode` policy operates on the inbound body independent of `upstreamSurface` — including on a passthrough `/v1/responses` request to a `responses`-native model (`enforce` mode rejects before the native transport is called); add a test. *(Satisfies: "unknown_field_mode still applies on passthrough")*
- [ ] 7.3 Verify error rendering: a native transport's `UpstreamHttpError`/`UpstreamTimeoutError` surfaces in the client surface's format via `sendRouteError`. *(Satisfies: "Upstream errors SHALL surface in the client surface's error format")*

## 8. Backward-compatibility verification

- [ ] 8.1 Run the existing route/translation/resilience test suite unchanged against `chat-completions`-defaulted models; assert no regression. *(Satisfies: "backward compatibility SHALL be preserved for chat-completions models")*
- [ ] 8.2 Run the e2e verification matrix (`Hi` + `List all files in the current directory` against all three endpoints) on a `chat-completions` config; confirm all six succeed. *(Satisfies: backward compat, project verification protocol)*
