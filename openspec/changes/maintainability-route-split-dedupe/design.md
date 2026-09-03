# Design — maintainability-route-split-dedupe

## 1. The hard constraint: behavior preservation

Every change in this proposal is a **mechanical extraction or deduplication with no logic change**. The acceptance gate is the existing test suite passing with identical results; no new behavior is introduced and no existing behavior is removed. The one externally observable delta — normalizing the request-id header casing to `X-Request-Id` across all three upstream clients — is a semantic no-op because HTTP headers are case-insensitive (RFC 9110 §5.1), and is called out separately in §5.

This constraint governs sequencing (§7): leaf modules are extracted first, each step leaves tests green, and the upstream-client deduplication is done per-client so a regression in one surfaces before the next is touched.

## 2. Capability-spec decision

**Decision:** Debt 1 **MODIFIES** the existing `responses-route-split` capability; Debt 2 creates a **new** `upstream-client-dedup` capability.

### Why not supersede `responses-route-split` with a new change

The `responses-route-split` capability (from archived change `2026-07-31-split-monolithic-responses`) is the canonical home for the module-boundary contract of `responses.ts`. Its intent — thin registration module delegating to focused submodules — is still correct and still desired; only its completion is partial and its symbol lists are stale. OpenSpec best practice is that a coherent *new* behavior gets its own capability, while *completing or correcting* an existing one extends it. This change does the latter for Debt 1: a MODIFIED delta that (a) mandates the four un-extracted modules, and (b) reconciles the spec's symbol lists with the code as it actually stands.

Two reconciliations are in scope, both already true in the code and now made normative:

1. **`error-senders.ts` shape.** The spec lists `RouteError`, `sendError`, `sendAnthropicError`, `sendOpenAiError`. The implementation extracted a **unified** `sendRouteError` (plus `ErrorFormat`) instead — a deliberate design improvement during `2026-08-27-consolidate-error-handling`. The MODIFIED delta restates the requirement to match: `error-senders.ts` exports `sendRouteError` (unified, strategy-selected error format) and re-exports `RouteError`. The three named senders are dropped from the SHALL list.
2. **Copilot-proxy location.** The spec implies copilot-proxy functions move from `responses.ts` to `copilot-proxy-adapter.ts`. In reality they moved to `request-pipeline.ts`, which this change relocates to `copilot-proxy-adapter.ts` as the spec intended. The MODIFIED delta names the actual symbol set (§3 of the responses-route-split delta).

### Why a new `upstream-client-dedup` capability for Debt 2

The upstream-client deduplication is a coherent new behavior — a shared error-mapper factory, shared request-options/header helpers, an SSE-header helper, and stream-driver consolidation — that spans `src/upstream/*` and `src/shared.ts`, none of which is in scope for `responses-route-split` (a routes-only capability). It gets its own capability spec with ADDED requirements.

## 3. Extraction boundaries — Debt 1 (responses-route-split)

Source of truth: the structural audit of `responses.ts` (1319 lines) and `request-pipeline.ts` (1161 lines). Every function below moves verbatim; the import graph is preserved (see §6).

### 3.1 `src/routes/request-parsers.ts` (new)

Moves from `responses.ts`:

| Symbol | Source lines | Kind |
|---|---|---|
| `metadataValueSchema`, `requestBodySchema` | `responses.ts:72-91` | zod schemas (const) |
| `ParsedResponseRequest`, `ParsedAnthropicMessagesRequest`, `ParsedChatCompletionsRequest` | `responses.ts:148-154` | type aliases |
| `parseResponseRequest` | `responses.ts:426-523` | function |
| `parseAnthropicMessagesRequest` | `responses.ts:525-546` | function |
| `parseChatCompletionsRequest` | `responses.ts:548-582` | function |
| `wrapFieldErrors` | `responses.ts:584-601` | function |
| `buildTranslationOptions` | `responses.ts:603-631` | function |
| `hasUsableInput`, `hasUsableInputItemContent`, `hasUsableMessageContent` | `responses.ts:1148-1190` | predicates |
| `hasAnthropicVersionHeader`, `getStatusFilter`, `formatZodError` | `responses.ts:1192-1215` | predicates/helpers |
| `isResponseInput`, `isResponseInputItem`, `isResponseMessageItem`, `isResponsesTool`, `isResponseContentPart`, `isResponseRole` | `responses.ts:1217-1319` | type guards |

Imports it pulls in: `zod`, contract types (`ResponseRequest`, `AnthropicMessagesRequest`, `ChatCompletionRequest`, `ResponseInput*`, `ResponsesToolChoice`), `RouteError`/`TranslatorFieldError`, `TranslationOptions` (from `request-pipeline.ts` — see §6 for the cycle-avoidance note).

### 3.2 `src/routes/model-records.ts` (new)

Moves from `responses.ts`:

| Symbol | Source lines | Kind |
|---|---|---|
| `ModelRecord` | `responses.ts:93-126` | interface |
| `AnthropicModelRecord` | `responses.ts:128-138` | interface |
| `intersectChainModalities` | `responses.ts:167-184` | function |
| `createModelRecord`, `createCopilotModelRecord`, `createChainModelRecord` | `responses.ts:186-310` | functions |
| `getAllModelRecords`, `filterModelRecords`, `createModelsList` | `responses.ts:312-336` | functions |
| `createAnthropicModelRecord`, `createAnthropicCopilotModelRecord`, `createAnthropicChainModelRecord`, `createAnthropicModelsList` | `responses.ts:338-391` | functions |

Imports it pulls in: `GatewayModelConfig`, `ModelChainConfig`, `RegisteredCopilotProxyModel`, `AppConfig`.

### 3.3 `src/routes/stream-helpers.ts` (new)

Moves from `responses.ts`:

| Symbol | Source lines | Kind |
|---|---|---|
| `translateCopilotResponseStream` | `responses.ts:393-408` | async generator |
| `translateCopilotAnthropicStream` | `responses.ts:410-424` | async generator |
| `translateStream` | `responses.ts:633-649` | async generator |
| `translateAnthropicStream` | `responses.ts:651-666` | async generator |
| `translateWithStreamTranslator` | `responses.ts:668-689` | async generator (the consolidation template) |

Moves from `request-pipeline.ts`:

| Symbol | Source lines | Kind |
|---|---|---|
| `createReadableStreamFromAsyncIterable` | `request-pipeline.ts:569-589` | function |
| `readableStreamToAsyncIterable` | `request-pipeline.ts:712-729` | async generator |

Imports it pulls in: the translator factories (`createChatCompletionStreamTranslator`, `createAnthropicMessageStreamTranslator`, `createChatCompletionFromResponsesStreamTranslator`, `createChatCompletionFromAnthropicStreamTranslator`), `createCopilotChatCompletionStream` (now from `copilot-proxy-adapter.ts`), `TranslationOptions`, `CopilotProxyRequestHandle`.

### 3.4 `src/routes/copilot-proxy-adapter.ts` (new)

Moves from `request-pipeline.ts`:

| Symbol | Source lines | Kind |
|---|---|---|
| `getAllowedCopilotPrefixes` | `request-pipeline.ts:263-265` | function |
| `isAllowedCopilotProxyModel` | `request-pipeline.ts:267-269` | function |
| `getCopilotProxyModelOrThrow` | `request-pipeline.ts:296-314` | function |
| `buildCopilotProxyRequest` | `request-pipeline.ts:316-368` | function |
| `dispatchCopilotProxyRequest` | `request-pipeline.ts:370-387` | function |
| `translateCopilotUsage` | `request-pipeline.ts:389-401` | function |
| `getCopilotErrorStatus` | `request-pipeline.ts:403-407` | function |
| `collectCopilotCompletion` | `request-pipeline.ts:409-481` | function |
| `createCopilotChatCompletionChunk` | `request-pipeline.ts:483-539` | function |
| `createCopilotChatCompletionStream` | `request-pipeline.ts:541-563` | async generator |
| `normalizeCopilotMaxTokens` | `request-pipeline.ts:699-705` | function |

The pipeline `handle()` references these at four seams (`request-pipeline.ts:856`, `:880`, `:899`, `:903`); after extraction `request-pipeline.ts` imports them from `./copilot-proxy-adapter.js`.

### 3.5 What stays in `responses.ts`

`ResponsesRoutesOptions` (`responses.ts:140-146`), `withPerCallSettings` (`responses.ts:691-728`), and `responsesRoutes` (`responses.ts:730-1146`) — the route plugin, the `getClient` cache, the three surface strategy objects (`responsesSurface`/`anthropicSurface`/`chatCompletionsSurface`), the handler closures, and the route registrations. These are the registration core; the surface strategies are wiring, not extractable logic.

### 3.6 What stays in `request-pipeline.ts`

The shared control-flow generalization: `Surface`/`PipelineContext`/`ParsedRequest`/`CanonicalTranslators`/`TranslationOptions` types, `createRequestPipeline` + its nested `handle`, `createUpstreamDisconnectController`, `resolveModel`/`ensureModelRuntimeReady`/`isChainDescriptor`/`getEffectiveRequestedModel`, the chain helpers (`setChainResponseHeaders`, `ensureModelActive`, `ensureChainRuntimeReady`, `ensureChainRequestCompatibility`), the Responses unknown-field policy (`handleResponsesUnknownFields`, `listUnknownResponsesTopLevelFields`, `incrementUnknownFieldCounter`, `RESPONSES_ALLOWED_TOP_LEVEL_FIELDS`), `normalizeOptionalString`, and `isRecord` (renamed per §8).

## 4. Extraction boundaries — Debt 2 (upstream-client-dedup)

### 4.1 Shared error-mapper factory — `createUpstreamErrorMapper`

Lives in `src/upstream/transport.ts` (the existing shared home for `UpstreamHttpError`/`UpstreamTimeoutError`/`createSseReadableStream`). Signature:

```ts
interface UpstreamErrorMapperDeps {
  logger?: LoggerLike;
  /** Per-surface log label, e.g. "/chat/completions", "/responses", "/v1/messages". */
  surface: string;
}
function createUpstreamErrorMapper(
  deps: UpstreamErrorMapperDeps,
): (error: unknown, request: { model?: string }, stream: boolean) => Error;
```

The factory captures `surface` and `logger` in closure and returns a `toUpstreamError` whose body is the ~65-line mapping currently triplicated — the timeout branch (`APIConnectionTimeoutError` → `UpstreamTimeoutError`, status 504, MUST precede the `APIError` branch), the `APIError` branch (`constructor.name` preservation → `UpstreamHttpError` with `status ?? 502`), and the catch-all `Error`. The only per-surface variation — the log message string (`"Upstream /chat/completions request timed out."` etc.) — is interpolated from `surface`.

The three clients each replace their private `toUpstreamError` with a single `private readonly mapError = createUpstreamErrorMapper({ logger: this.logger, surface: "<path>" })` and call `this.mapError(error, request, stream)`.

**OpenAI vs. Anthropic SDK identity:** `ChatCompletionsClient` and `ResponsesClient` import `APIError`/`APIConnectionTimeoutError` from `openai`; `MessagesClient` imports them from `@anthropic-ai/sdk`. The factory is parameterized over the SDK error classes to avoid coupling `transport.ts` to either SDK. Two options:

- **Option A (preferred):** the factory accepts the two error classes as deps (`{ timeoutErrorCtor, apiErrorCtor }`), and each client passes its SDK's classes. `transport.ts` stays SDK-agnostic; the `instanceof` semantics are preserved exactly because each client's own SDK classes are used.
- **Option B:** keep the `instanceof`-and-`constructor.name`-fallback detection inline by having the factory accept a `isTimeoutError(error): boolean` predicate per client. More surface area, less faithful to the original.

Option A is chosen: it preserves the exact `instanceof` checks (no behavior change) while removing the ~65-line body triplication.

### 4.2 Shared `resolveRequestOptions` + `applyRequestId`

Also in `transport.ts`. The two methods are byte-identical across the three clients today. Extracted once:

```ts
function resolveRequestOptions(
  options: PerRequestOptions | undefined,
  instanceMaxRetries: number | undefined,
  instanceTimeoutMs: number | undefined,
): { maxRetries?: number; timeout?: number; headers?: Record<string, string>; signal?: AbortSignal };

const REQUEST_ID_HEADER = "X-Request-Id"; // single canonical casing (see §5)
function applyRequestId(requestOptions: { headers?: Record<string, string> }, requestId?: string): void;
```

Each client keeps its `instanceMaxRetries`/`instanceTimeoutMs` fields and delegates. `applyRequestId` uses the shared `REQUEST_ID_HEADER` constant, fixing the casing drift.

### 4.3 `setStreamingHeaders(reply)` — SSE-header helper

In `src/shared.ts`, alongside the existing `setSseHeaders`. The 4-line block becomes one call:

```ts
export function setStreamingHeaders(reply: FastifyReply): FastifyReply {
  return setSseHeaders(reply.code(200))
    .header("cache-control", "no-cache, no-transform")
    .header("connection", "keep-alive")
    .header("x-accel-buffering", "no");
}
```

Applied at all four sites: `request-pipeline.ts:884` (copilot stream), `:932` (chain stream), `:1081` (direct-model stream), `responses.ts:1003` (`onStream406`). The existing `setSseHeaders` (content-type only) is preserved for `ai-chat.ts`, which uses it without the extra three headers.

### 4.4 Stream-driver consolidation

The four generators collapse into one parameterized driver modeled on the existing `translateWithStreamTranslator` (`responses.ts:668-689`). The unified driver takes a source `AsyncIterable<string>` and a pre-constructed translator (`{ push(chunk): string[]; flush(): string[] }`) and runs the push/flush loop:

```ts
async function* driveStreamTranslator(
  source: AsyncIterable<string>,
  translator: { push(chunk: string): string[]; flush(): string[] },
): AsyncGenerator<string> {
  for await (const chunk of source) {
    for (const frame of translator.push(chunk)) yield frame;
  }
  for (const frame of translator.flush()) yield frame;
}
```

The four named entry points are preserved as thin wrappers (so call sites and the `Surface.copilotStreamTranslator`/`onStream406` seams compile unchanged) — each just constructs its translator + source and delegates to `driveStreamTranslator`. This is the lowest-risk consolidation: the named functions survive as stable API, the body triplication is gone.

### 4.5 `isRecord` reconciliation

Two functions, two semantics:

| Location | Implementation | Arrays | Intent |
|---|---|---|---|
| `src/shared.ts:8` | `typeof v === "object" && v !== null && !Array.isArray(v)` | rejected | strict record predicate (general use) |
| `src/routes/request-pipeline.ts:755` | `typeof v === "object" && v !== null` | accepted | Responses unknown-field scan |

**Decision: rename the pipeline variant to `isRecordOrArray`**, keep `shared.ts`'s `isRecord` as the strict default. The array-accepting behavior is verified intentional — the "Candidate 8" comment (`request-pipeline.ts:749-754`) documents it as "preserved verbatim from the original `responses.ts` to avoid a behavior change," and the sole call site (`listUnknownResponsesTopLevelFields`, `request-pipeline.ts:759`) calls `Object.keys(body)` on the result; for an array body `Object.keys` yields index strings, which are then filtered against `RESPONSES_ALLOWED_TOP_LEVEL_FIELDS` and never match, yielding `[]` — i.e. an array body is treated as "no unknown top-level fields," which is the pre-existing behavior. Renaming (not consolidating) preserves that exactly while making the divergence visible at the call site. The comment is updated to drop the "follow-up" framing now that the divergence is named and intentional.

**Why not consolidate into one parameterized predicate?** Because the two call sites genuinely want different semantics, and a single function with a flag is worse than two honestly-named functions. The `shared.ts` strict form is the right default for the rest of the codebase; the Responses scan deliberately accepts arrays. Naming them apart makes that legible.

## 5. The request-id header casing — explicit risk callout

Today: `ChatCompletionsClient` (`chat-completions-client.ts:179`) and `MessagesClient` (`messages-client.ts:192`) emit `X-Request-ID` (capital `D`); `ResponsesClient` (`responses-client.ts:183`) emits `X-Request-Id` (lowercase `d`). After this change all three emit `X-Request-Id` via the shared `REQUEST_ID_HEADER` constant.

**Resolution:** the canonical constant is `X-Request-ID` — the majority casing (2 of 3 clients: `ChatCompletionsClient` at `chat-completions-client.ts:179` and `MessagesClient` at `messages-client.ts:192` both emit `"X-Request-ID"` with a capital `D`). `ResponsesClient` (`responses-client.ts:183`, lowercase `d` → `"X-Request-Id"`) is the single outlier normalized to the majority casing.

**Risk assessment:** HTTP/1.1 and HTTP/2 treat header field names as case-insensitive (RFC 9110 §5.1). Node's HTTP server, Fastify, the OpenAI SDK, and the Anthropic SDK all normalize header names on read, so a case-sensitive intermediary would be non-conformant. The change is therefore a **semantic no-op**. The one caveat: the Responses path's *emitted* casing changes (`X-Request-Id` → `X-Request-ID`), so an exact-byte header observer on the upstream request (e.g. a naive proxy logging the literal header name) would see that one path's casing flip. This blast radius is confined to the Responses path only (the other two clients already emit the target casing), and the shift is one HTTP mandates be ignored. Choosing the majority casing minimizes the number of clients whose emitted bytes change. This is the single externally observable delta in the whole change and is documented as a no-op-by-RFC.

## 6. Import graph and cycle avoidance

The extracted modules form a clean DAG. The one potential cycle — `request-parsers.ts` needs `TranslationOptions` (defined in `request-pipeline.ts`), and `request-pipeline.ts` no longer needs parsers — is acyclic (parsers → pipeline-types, one direction). `stream-helpers.ts` imports `createCopilotChatCompletionStream` from `copilot-proxy-adapter.ts` (one direction); `copilot-proxy-adapter.ts` does not import `stream-helpers.ts`. `responses.ts` imports from all four new modules + `request-pipeline.ts` + `error-senders.ts`. No new cycles are introduced; the existing `responses.ts → request-pipeline.ts` edge is unchanged.

Re-exports for backward compatibility follow the `error-senders.ts` precedent: `responses.ts` re-exports `RouteError` from `../errors.js` today (`responses.ts:159`); similarly, any symbol previously importable from `responses.ts` (e.g. `isRecord`, `createModelsList`) that external consumers import SHALL remain resolvable from `responses.ts` via re-export, OR the consumers SHALL be updated to the new canonical import path. The audit found the only external importers of these symbols are within `src/routes/` and `src/` themselves; the implementation stage updates them.

## 7. Sequencing (rationale for tasks.md ordering)

Extractions are ordered leaf-first so each step's tests stay green and a regression bisects to one module:

1. **`setStreamingHeaders` helper** (Debt 2, isolated, no logic change) — ship first; it's a pure replace-4-lines-with-1-call that exercises the test suite immediately.
2. **`request-parsers.ts`** — leaf module (no dependency on the other new modules).
3. **`model-records.ts`** — leaf module.
4. **`copilot-proxy-adapter.ts`** — depends on nothing new (moves functions out of `request-pipeline.ts`).
5. **`stream-helpers.ts`** — depends on `copilot-proxy-adapter.ts` (for `createCopilotChatCompletionStream`); extracted after it.
6. **`responses.ts` slim-down** — now imports from the four new modules; verified once all exist.
7. **Upstream-client dedup** — `createUpstreamErrorMapper` + shared options, done per-client (`ChatCompletionsClient` → `ResponsesClient` → `MessagesClient`) so a regression surfaces per client.
8. **`isRecord` rename** — last, isolated, single call site + comment update.

## 8. Risk: `responses.ts` was just touched by improvements #3/#4

`responses.ts` grew to 1319 lines during the `upstream-surface` (#3) and `translation-fidelity` (#4) work (branch `feat/translation-fidelity-impl@916aece`). The extraction MUST NOT regress that work. Mitigations:

- **Behavior-preserving by construction** — every moved function is copied verbatim, not rewritten. The `toUpstreamError` factory preserves the exact `instanceof`-precedence (timeout branch before `APIError` branch) and `constructor.name` logic; the stream-driver consolidation preserves the exact push/flush ordering.
- **The test suite is the gate.** The #3/#4 changes added translation-fidelity scenarios (the seven silent-data-loss sites) and upstream-surface scenarios (passthrough, cross-surface, 406 fallback). These pin the behavior the extraction must preserve; running them after each extraction step (§7) is the regression check.
- **No logic touch** in the surface strategy objects (`responsesSurface`/`anthropicSurface`/`chatCompletionsSurface`) or the `onStream406` handler — these stay inline in `responses.ts` untouched; only their callees move to extracted modules.
- **Header casing normalization** is the one semantic-adjacent change and is confined to the upstream clients (Debt 2), gated by the §5 no-op-by-RFC analysis, applied last so it bisects cleanly.

## 9. Open decisions deferred to implementation

- Whether `ResponsesRoutesOptions` moves to a `routes/types.ts` or stays in `responses.ts` — implementation-stage, no behavior impact. Default: stays.
- Whether `normalizeOptionalString` moves to `shared.ts` (it's a generic utility) — implementation-stage; default: leave in `request-pipeline.ts` to keep this change's blast radius to the mandated modules.
- Whether the `getEffectiveRequestedModel`/`resolveModel` overlap is consolidated — explicitly out of scope (non-goal); they overlap but are not duplicated verbatim.
