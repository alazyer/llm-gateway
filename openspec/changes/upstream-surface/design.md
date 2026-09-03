## Context

This change generalizes the gateway from "one upstream transport (Chat Completions) with everything translated through it" to "each model speaks a native upstream surface; the gateway selects a native transport by surface and translates only cross-surface." The implementation is **already in code** on `develop@d434cf5`; this document captures the load-bearing architectural rationale that today lives only in code comments, so the Planner, Coder, and Verifier can finish the genuinely-remaining work (capability-gating tests, backward-compat verification, fallback observability) without re-deriving it.

Vocabulary is defined in `CONTEXT.md` (repo root). The load-bearing terms:

- **Surface** — a client-facing wire protocol (Responses, Chat Completions, Anthropic Messages). Not "endpoint" or "route."
- **Upstream surface** — the wire protocol a given upstream model speaks natively. A property of a model, not of the gateway.
- **Canonical surface (the pivot)** — Chat Completions, the internal hub. Both the copilot-proxy branch and the chain branch take a Chat Completions request as input (they speak pivot on the way in); all Responses/Anthropic exit translation translates *from* Chat Completions *to* the requesting surface. The direct-model branch may bypass the pivot when the gateway surface equals the model's upstream surface.

## Decisions

### D1. Chat Completions is the pivot (not a generic "intermediate representation")

The gateway's internal hub is a *specific surface* — Chat Completions — not a neutral abstraction. `request-pipeline.ts` records why:

> The copilot-proxy branch and the chain branch both take a `ChatCompletionRequest` as input (they speak pivot on the way in), and all Responses / Anthropic exit translation translates *from* Chat Completions *to* the requesting surface. The direct-model branch may bypass the pivot when the gateway surface equals the model's upstream surface (no translation needed).

Rationale: (a) Chat Completions is the only surface every model spoke natively before this feature, so it was already the de-facto internal shape; (b) the copilot-proxy protocol and the chain inter-member handoff are both CC-shaped, so the inbound branch and the chain branch are already pivot-speaking — making the pivot anything else would add a hop on those paths; (c) every existing translator (Responses↔CC, Anthropic↔CC) is already expressed against CC. Treating the pivot as a *named surface* (not an `IntermediateRepresentation` type) keeps the type system honest: a `ChatCompletionsTransport` is `UpstreamTransport<ChatCompletionRequest, ChatCompletionResponse>`, and the "pivot" is just the surface those branches happen to speak.

### D2. The `UpstreamTransport<P_Req, P_Resp>` interface is parameterized by surface-native types

`src/upstream/transport.ts` defines:

```ts
export interface UpstreamTransport<P_Req, P_Resp> {
  createCompletion(request: P_Req, requestId?, options?): Promise<P_Resp>;
  createCompletionStream(request: P_Req, requestId?, options?): Promise<ReadableStream<Uint8Array>>;
}
```

Each native client implements this for its *own* wire format — `createCompletion` returns the surface's native non-stream response object and `createCompletionStream` returns the surface's native SSE byte stream, NOT a Chat-Completions-shaped object. This is the contract that lets the pipeline pair a `(client × upstreamSurface)` cell with the correct translator pair without the transport itself translating.

`ChatCompletionsTransport` is deliberately NOT renamed. It stays the chat-completions specialization (`UpstreamTransport<ChatCompletionRequest, ChatCompletionResponse>`) so its 5 import sites (`app.ts`, `chain-executor.ts`, `ai-chat.ts`, `responses.ts`, `request-pipeline.ts`) compile unchanged — only the generalized interface lives in `transport.ts`.

The shared primitives are extracted surface-agnostically:
- `PerRequestOptions` (`timeoutMs`, `maxRetries`, `signal`, `abortController`) — the disconnect-wiring and stall-watchdog fields are surface-agnostic.
- `UpstreamHttpError` / `UpstreamTimeoutError` hierarchy — `UpstreamTimeoutError` subclasses `UpstreamHttpError` so the existing `sendError`/`sendAnthropicError`/`sendOpenAiError` branches (which read `error.statusCode`) render a 504 with no per-route error-path change. Its `statusText` is the stable label `"Upstream Timeout"` (not the SDK's `constructor.name`), which is what `ai-chat`'s `isConnectionFailure` string gate keys off — after this change a timeout no longer matches that gate and passes through as 504.
- `createSseReadableStream` — the streaming watchdog, surface-agnostic because it inspects only chunk-arrival timing, not chunk content.

### D3. The `Surface<P>` strategy interface and `translatorsFor(upstreamSurface)` dispatch

The pipeline (`src/routes/request-pipeline.ts`) owns the shared control flow: parse → resolve target (copilot-proxy / chain / direct-model) → capability gating → translate-to-canonical / pass-through → invoke backend transport → translate-from-canonical / pass-through → stream/non-stream with SSE framing + disconnect wiring → `sendRouteError(format)` catch. Everything that genuinely varies by surface lives in a per-surface `Surface<P>` strategy:

```ts
export interface Surface<P extends ParsedRequest = ParsedRequest> {
  format: ErrorFormat;
  parse: (body: unknown) => P;
  translatorsFor: (upstreamSurface: UpstreamSurface) => CanonicalTranslators<P, unknown, unknown>;
  resolveClientSurface?: (upstreamSurface: UpstreamSurface) => UpstreamSurface;
  buildTranslationOptions?: (parsed: P, publicModel: string) => TranslationOptions;
  copilotStreamTranslator?: (...) => AsyncIterable<string>;
  handleUnknownFields?: (...);   // Responses-only
  onStream406?: (...);            // Anthropic-only
}
```

The three surfaces are defined in `src/routes/responses.ts`: `responsesSurface` (`:813`), `anthropicSurface` (`:873`), `chatCompletionsSurface` (`:958`). Each route handler is a single `pipeline.handle(surface, request, reply)` call (`:1019`, `:1024`, `:1029`).

`translatorsFor(upstreamSurface)` is the dispatch table. For each `(client surface × upstream surface)` cell it returns one of three kinds of translator triple:
- **Identity (passthrough)** — on the diagonal (client surface == upstream surface): parse → swap `model` → forward the native body; return the native response/stream byte-for-byte. No pivot hop.
- **Real cross-surface** — one side is Chat Completions: the existing CC↔Responses or CC↔Anthropic reverse translators, wired so the non-CC side speaks its native surface upstream (no pivot hop when the client is CC and the model is Responses/Anthropic-native).
- **Observable pivot fallback** — both sides non-CC (the four cross-family pairs, e.g. Responses-client ↔ Anthropic-native-upstream): fall back to the CC pivot translators AND a CC-shaped client, with a `log.warn` + `x-pivot-fallback: true` header (D5, §9.1/§9.2).

### D4. Chain vs direct-model disconnect-wiring difference (load-bearing, COM-434)

This is the most subtle invariant in the pipeline and MUST NOT be consolidated. The two streaming branches handle client-disconnect/abort differently, for a concrete Fastify-timing reason:

**Chain branch** (`request-pipeline.ts:932-933`) — bare `AbortController` + immediate `once("close")`:
```ts
const disconnectController = new AbortController();
request.raw.once("close", () => disconnectController.abort());
```
`executeChainStream` yields an *already-established* stream (the chain executor has already awaited the upstream call by the time it returns the async iterable), so the disconnect listener can be wired immediately — there is no pre-stream `await` window.

**Direct-model branch** (`request-pipeline.ts:1039-1052`) — deferred `createUpstreamDisconnectController().arm()`:
```ts
const { controller: disconnectController, arm: armDisconnect } =
  createUpstreamDisconnectController(request);
const upstreamStream = await client.createCompletionStream(...);
armDisconnect();   // ONLY after the stream is established
```
Here `await client.createCompletionStream(...)` has NOT resolved when Fastify's early `request.raw` `'close'` fires — in Fastify, the `'close'` event can fire once the request body is consumed, *before* the upstream stream is set up. Registering the listener before the `await` would forward that spurious early `'close'` and abort the controller before the SDK makes the upstream call; the SDK sees `signal.aborted === true` at call time and throws `APIUserAbortError` (mapped to 502). By deferring `arm()` until the stream exists, only a genuine mid-stream disconnect aborts the upstream fetch. `arm()` is idempotent (`once` + `abort()` are both no-ops after the first call), so normal stream completion leaves the controller untouched.

`createUpstreamDisconnectController` (`:237`) encodes this: it returns the controller plus a deferred `arm()` that wires `request.raw.once("close", () => controller.abort())` only when called. This mirrors the per-attempt controller pattern already used by `executeChainStream`. **Do not "simplify" by moving the chain branch onto the deferred pattern or vice versa** — each is correct for its own resolution timing, and swapping either breaks the 502/abort behavior (COM-434).

### D5. v1 cross-family pivot fallback (observable) and its v2 migration path

For the four cross-family pairs where neither the client surface nor the model's upstream surface is Chat Completions (Responses-client ↔ Anthropic-native-upstream, and Anthropic-client ↔ Responses-native-upstream — two pairs, each bidirectional), v1 ships **no direct translator**. Instead the surface's `resolveClientSurface` hook rewrites the model's upstream surface to `"chat-completions"`:

- `responsesSurface.resolveClientSurface` (`responses.ts:860`): `upstreamSurface === "anthropic-messages" ? "chat-completions" : upstreamSurface`
- `anthropicSurface.resolveClientSurface` (`responses.ts:929`): `upstreamSurface === "responses" ? "chat-completions" : upstreamSurface`
- `chatCompletionsSurface` has no hook (the client always matches the upstream surface natively — CC is the pivot).

At the call site (`request-pipeline.ts:1023-1028`) the resolved client surface overrides the model's surface for the `getClient` lookup only, so the native transport is a `ChatCompletionsClient` paired with the CC pivot translators. Both the translators AND the client are CC-shaped on the fallback path.

The fallback is **no longer silent in v1** (Task 9, §9.1/§9.2) — when the resolved client surface differs from the model's declared upstream surface (i.e. a `resolveClientSurface` override fired for a `responses`/`anthropic-messages` model pivoted to `chat-completions`), the pipeline emits a `log.warn` carrying `requestId` / `clientSurface` / `declaredUpstreamSurface` / `resolvedSurface` / `publicModel`, and sets an always-on `x-pivot-fallback: true` response header. Both signals are wired at the `resolveClientSurface` override site in `request-pipeline.ts`, before the `if (stream)` branch, so the streaming and non-streaming paths both carry them. The header is **always-on (no config flag)**: it is the cheapest reliable operator signal, and config-flagging a v1 observability hook adds surface area for no gain. This keeps the "ship the diagonal + the CC-native pairs now, defer the cross-family pairs" trade-off while closing the zero-observability risk an operator could not previously tell when the fallback was taken.

**v2 migration path:** add direct Responses↔Anthropic translators and wire them as the cross-family `translatorsFor` entries, removing the `resolveClientSurface` rewrite for those pairs. The seam is already real — `translatorsFor` and `resolveClientSurface` are independent hooks, so a v2 translator pair replaces the fallback without touching the pipeline core. The fallback observability makes the v2 migration auditable: once the `log.warn` / `x-pivot-fallback` signal goes quiet (the overrides are removed and the cross-family pairs are native), the migration is complete.

### D6. `onStream406` 406-fallback gating on `upstreamSurface === "chat-completions"`

The Anthropic surface carries an `onStream406` hook (`responses.ts:933`): when the upstream rejects a streaming `Accept` header with HTTP 406, it retries non-stream and synthesizes a full Anthropic SSE stream from the response. The hook is invoked at the direct-model streaming call site (`request-pipeline.ts:1062-1104`) and is **gated on the model's resolved upstream surface being `"chat-completions"`**:

```ts
// request-pipeline.ts:1063
if (!(error instanceof UpstreamHttpError) || error.statusCode !== 406 || !surface.onStream406) {
  throw error;
}
// request-pipeline.ts:1083 — the surface gate:
if (parseUpstreamSurface(selectedModel.upstreamSurface) !== "chat-completions") {
  throw error;
}
```

Rationale: the 406 arises from the streaming `Accept` header the Chat-Completions pivot path sends. The hook is an Anthropic-client-surface property that retries non-stream *through a Chat-Completions transport* and translates the CC response back to Anthropic — it only applies when the model's native upstream IS Chat Completions. For an `anthropic-messages`-native model the `MessagesClient` does not send that header, so a 406 on that path is a genuine upstream error surfaced as-is — the hook is never reached. `parseUpstreamSurface` normalizes undefined/unrecognized values to the `"chat-completions"` default (`config.ts:147`), so a model with no explicit surface (the pre-feature default) still gets the fallback. The guard narrows the cast below it (`client as ChatCompletionsTransport`, `upstreamRequest as ChatCompletionRequest`) to the pivot path where the transport and request are provably CC-shaped. **No hook signature change** — the guard is the call-site `if` the spec mandates.

### D7. Client cache key includes the surface segment

`getClient` (`responses.ts:696`) caches transports in `Map<string, UpstreamTransport<unknown, unknown>>` keyed by `${model.baseUrl}::${model.apiKey}::${model.upstreamSurface}` (`:705`). The surface segment is load-bearing: a provider exposing both Chat-Completions and Messages endpoints under one `baseUrl::apiKey` tuple yields two distinct cached transports (no collision, no cross-surface reuse). Per-call timeout/retry settings are applied via `withPerCallSettings` (a thin wrapper, `:653`) and are NOT folded into the cache key — so a cached client is never pinned to a stale timeout and per-model overrides can differ between calls to the same `baseUrl::apiKey` tuple. The cache is widened to `UpstreamTransport<unknown, unknown>` at the boundary so one cache holds all three transports; the surface segment in the key prevents a transport from serving the wrong surface, and the surface's `translatorsFor(upstreamSurface)` seam pairs the concrete request type correctly.

### D8. Capability gating applies on the direct-model branch, before transport selection

Capability gating (`supportsStreaming`, `supportsTools`) runs in the pipeline's direct-model branch (`request-pipeline.ts:984-999`) BEFORE the native transport is selected via `selectedModel.upstreamSurface` (`:1011`). This means a non-streaming or non-tool `responses`- or `anthropic-messages`-native model is rejected with a 400 before any native transport is constructed — the gate is surface-agnostic. The Responses-only `unknown_field_mode` policy (`handleUnknownFields`, `:982`) also runs on the inbound body independent of `upstreamSurface`, including on a passthrough `/v1/responses` request to a `responses`-native model (`enforce` mode rejects before the native transport is called). Verifying these gates for the non-CC native surfaces is task 7 (genuinely unfinished).

## Trade-offs

- **Observable fallback (D5)** buys v1 shippability while keeping the fallback auditable via task 9 (log.warn + header) rather than silent.
- **Keeping `ChatCompletionsTransport` un-renamed (D2)** preserves 5 import sites but leaves a slightly inconsistent name (it is the chat-completions specialization, not "the" transport). Acceptable: the alias comment documents it.
- **Widening the cache to `UpstreamTransport<unknown, unknown>` (D7)** loses some per-entry type precision; acceptable because the surface-segmented key plus the `translatorsFor` seam make a cross-surface mismatch impossible at runtime.

## Open architectural items

- **Capability spec (resolved in-change; archive step pending).** The change ships a change-local delta spec at `openspec/changes/upstream-surface/specs/upstream-surface/spec.md` — 13 ADDED requirements with testable scenarios, covering transport selection, the translation matrix, the pivot fallback, the cache key, the 406 gating, capability gating, unknown-field policy, and backward compatibility. `openspec validate upstream-surface` passes. The *archived* capability spec under `openspec/specs/upstream-surface/spec.md` will be created by the OpenSpec archive step when the change is closed out; until then the change-local delta is authoritative.
