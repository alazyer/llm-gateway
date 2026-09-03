# Tasks — maintainability-route-split-dedupe

Ordered leaf-first so each step leaves the test suite green (see `design.md` §7). Each task cites the requirement it satisfies and the target file(s). Implementation is Stage 2/3 scope; this list is the requirement-aligned work breakdown.

## Phase A — Debt 2 isolated helpers (lowest risk, no extraction yet)

### Task A1 — Add `setStreamingHeaders` helper to `src/shared.ts`
- **Satisfies:** `upstream-client-dedup` → "The SSE streaming response-header block SHALL be a single shared helper".
- **Target:** `src/shared.ts`.
- **Work:** Add `setStreamingHeaders(reply)` wrapping `setSseHeaders(reply.code(200))` + the three `.header(...)` calls. Leave `setSseHeaders` intact for `ai-chat.ts`.
- **Verify:** typecheck + tests green (helper unused yet).

### Task A2 — Replace the four inline SSE blocks with `setStreamingHeaders(reply)` calls
- **Satisfies:** `upstream-client-dedup` → "All streaming paths use the shared helper" / "The shared helper sets the exact same headers".
- **Targets:** `src/routes/request-pipeline.ts:884`, `:932`, `:1081`; `src/routes/responses.ts:1003`.
- **Work:** At each of the four sites, replace the 4-line `setSseHeaders(reply.code(200)).header(...).header(...).header(...)` block with `setStreamingHeaders(reply)`. Update imports.
- **Verify:** tests green; the four paths emit identical headers.

## Phase B — Debt 1 leaf-module extractions (responses-route-split)

> Each extraction is mechanical cut-paste: move the symbols verbatim, add the imports the symbols need, update `responses.ts`/`request-pipeline.ts` to import from the new module, re-export for backward compat where external consumers import from the old path. Run typecheck + tests after each task.

### Task B1 — Create `src/routes/request-parsers.ts`
- **Satisfies:** `responses-route-split` → "Request parsing SHALL be isolated in a dedicated module".
- **Source:** `src/routes/responses.ts` — zod schemas (`metadataValueSchema`, `requestBodySchema`, `:72-91`), parsed-request type aliases (`:148-154`), `parseResponseRequest` (`:426-523`), `parseAnthropicMessagesRequest` (`:525-546`), `parseChatCompletionsRequest` (`:548-582`), `wrapFieldErrors` (`:584-601`), `buildTranslationOptions` (`:603-631`), and the predicates/type guards (`:1148-1319`: `hasUsableInput`, `hasUsableInputItemContent`, `hasUsableMessageContent`, `hasAnthropicVersionHeader`, `getStatusFilter`, `formatZodError`, `isResponseInput`, `isResponseInputItem`, `isResponseMessageItem`, `isResponsesTool`, `isResponseContentPart`, `isResponseRole`).
- **Imports to pull in:** `zod`, contract types, `RouteError`/`TranslatorFieldError`, `TranslationOptions` (from `request-pipeline.ts` — acyclic).
- **Verify:** typecheck + tests green; `responses.ts` imports parsers from `./request-parsers.js`.

### Task B2 — Create `src/routes/model-records.ts`
- **Satisfies:** `responses-route-split` → "Model metadata construction SHALL be isolated in a dedicated module".
- **Source:** `src/routes/responses.ts` — `ModelRecord` (`:93-126`), `AnthropicModelRecord` (`:128-138`), `intersectChainModalities` (`:167-184`), `createModelRecord`/`createCopilotModelRecord`/`createChainModelRecord` (`:186-310`), `getAllModelRecords`/`filterModelRecords`/`createModelsList` (`:312-336`), `createAnthropicModelRecord`/`createAnthropicCopilotModelRecord`/`createAnthropicChainModelRecord`/`createAnthropicModelsList` (`:338-391`).
- **Imports to pull in:** `GatewayModelConfig`, `ModelChainConfig`, `RegisteredCopilotProxyModel`, `AppConfig`.
- **Verify:** typecheck + tests green; `responses.ts` imports model records from `./model-records.js`.

### Task B3 — Create `src/routes/copilot-proxy-adapter.ts`
- **Satisfies:** `responses-route-split` → "Copilot-proxy integration SHALL be isolated in a dedicated module".
- **Source:** `src/routes/request-pipeline.ts` — `getAllowedCopilotPrefixes` (`:263-265`), `isAllowedCopilotProxyModel` (`:267-269`), `getCopilotProxyModelOrThrow` (`:296-314`), `buildCopilotProxyRequest` (`:316-368`), `dispatchCopilotProxyRequest` (`:370-387`), `translateCopilotUsage` (`:389-401`), `getCopilotErrorStatus` (`:403-407`), `collectCopilotCompletion` (`:409-481`), `createCopilotChatCompletionChunk` (`:483-539`), `createCopilotChatCompletionStream` (`:541-563`), `normalizeCopilotMaxTokens` (`:699-705`).
- **Seams to update in `request-pipeline.ts`:** the four call sites at `:856`, `:880`, `:899`, `:903` now import from `./copilot-proxy-adapter.js`.
- **Verify:** typecheck + tests green; `request-pipeline.ts` imports copilot functions from the adapter.

### Task B4 — Create `src/routes/stream-helpers.ts`
- **Satisfies:** `responses-route-split` → "Stream adaptation SHALL be isolated in a dedicated module".
- **Source (from `responses.ts`):** `translateCopilotResponseStream` (`:393-408`), `translateCopilotAnthropicStream` (`:410-424`), `translateStream` (`:633-649`), `translateAnthropicStream` (`:651-666`), `translateWithStreamTranslator` (`:668-689`).
- **Source (from `request-pipeline.ts`):** `createReadableStreamFromAsyncIterable` (`:569-589`), `readableStreamToAsyncIterable` (`:712-729`).
- **Imports to pull in:** translator factories from `../translation/*`, `createCopilotChatCompletionStream` (from `./copilot-proxy-adapter.js`), `TranslationOptions`, `CopilotProxyRequestHandle`.
- **Verify:** typecheck + tests green; `responses.ts` and `request-pipeline.ts` import stream helpers from `./stream-helpers.js`.

### Task B5 — Slim `responses.ts` to the registration core
- **Satisfies:** `responses-route-split` → "responses.ts SHALL be a thin route registration module" / "responses.ts re-exports public symbols for backward compatibility".
- **Work:** Remove the extracted symbols; `responses.ts` retains only `ResponsesRoutesOptions`, `withPerCallSettings`, and `responsesRoutes` (the plugin, `getClient` cache, the three surface strategy objects, handler closures, route registrations). Re-export any symbol external consumers import from `responses.ts` (e.g. `createModelsList`, `RouteError`) from the new canonical modules.
- **Verify:** typecheck + tests green; `responses.ts` line count drops from ~1319 to the registration core.

## Phase C — Debt 2 upstream-client deduplication (`upstream-client-dedup`)

> Done per-client so a regression bisects to one transport. Each step: introduce the shared helper in `transport.ts`, switch one client to delegate, run typecheck + tests, then the next client.

### Task C1 — Add `createUpstreamErrorMapper` + shared options/header helpers to `src/upstream/transport.ts`
- **Satisfies:** `upstream-client-dedup` → "The three native transports SHALL share a single error-mapper factory" / "share request-options resolution and request-id injection".
- **Work:** Add `createUpstreamErrorMapper(deps)` (Option A from `design.md` §4.1 — accepts surface label + SDK error classes), `resolveRequestOptions`, `applyRequestId`, and the `REQUEST_ID_HEADER` constant (`"X-Request-ID"`).
- **Verify:** typecheck + tests green (helpers unused by clients yet).

### Task C2 — Switch `ChatCompletionsClient` to the shared helpers
- **Satisfies:** `upstream-client-dedup` → error-mapper / options / header scenarios (byte-identical behavior).
- **Target:** `src/upstream/chat-completions-client.ts`.
- **Work:** Replace private `toUpstreamError`/`resolveRequestOptions`/`applyRequestId` with delegation to the shared helpers. Pass `surface: "/chat/completions"` and the `openai` SDK error classes to the factory.
- **Verify:** typecheck + tests green; this client's error mapping, options resolution, and `X-Request-ID` header are byte-identical to before.

### Task C3 — Switch `ResponsesClient` to the shared helpers
- **Satisfies:** `upstream-client-dedup` → error-mapper / options scenarios + "The Responses path normalizes to the majority casing with no behavior change".
- **Target:** `src/upstream/responses-client.ts`.
- **Work:** Same delegation as C2 with `surface: "/responses"` and the `openai` SDK error classes. The request-id header casing normalizes from `X-Request-Id` to `X-Request-ID` (the documented no-op-by-RFC delta).
- **Verify:** typecheck + tests green; only this client's emitted header casing changes, by a case shift RFC 9110 §5.1 mandates be ignored.

### Task C4 — Switch `MessagesClient` to the shared helpers
- **Satisfies:** `upstream-client-dedup` → error-mapper / options / header scenarios (byte-identical behavior).
- **Target:** `src/upstream/messages-client.ts`.
- **Work:** Same delegation with `surface: "/v1/messages"` and the `@anthropic-ai/sdk` error classes.
- **Verify:** typecheck + tests green; all three transports now share the helpers.

## Phase D — Debt 2 stream-driver consolidation + isRecord reconciliation

### Task D1 — Consolidate the four stream-driver generators behind `driveStreamTranslator`
- **Satisfies:** `upstream-client-dedup` → "The push/flush stream-driver generators SHALL be consolidated behind a single driver".
- **Target:** `src/routes/stream-helpers.ts`.
- **Work:** Add `driveStreamTranslator(source, translator)` (modeled on the existing `translateWithStreamTranslator`, `design.md` §4.4). Rewrite the four named wrappers (`translateStream`, `translateAnthropicStream`, `translateCopilotResponseStream`, `translateCopilotAnthropicStream`) as thin wrappers that construct their translator + source and delegate. Preserve call-site signatures.
- **Verify:** typecheck + tests green; the four wrappers yield identical SSE sequences to their pre-consolidation implementations.

### Task D2 — Rename the pipeline `isRecord` to `isRecordOrArray`
- **Satisfies:** `upstream-client-dedup` → "The two isRecord predicates SHALL be named to reflect their array semantics".
- **Target:** `src/routes/request-pipeline.ts` (definition at `:755`, call site in `listUnknownResponsesTopLevelFields` at `:760`); update the `import { isRecord }` in `responses.ts:59` if it re-imports.
- **Work:** Rename the array-accepting variant to `isRecordOrArray`; update its doc comment to state the array-acceptance is intentional (no longer an open follow-up). Keep `shared.ts`'s strict `isRecord` unchanged. Update the one call site.
- **Verify:** typecheck + tests green; `shared.ts` `isRecord` rejects arrays, `isRecordOrArray` accepts them, the Responses unknown-field scan behavior is unchanged.

## Phase E — full-suite verification

### Task E1 — Run the full test suite + typecheck across all three endpoints
- **Satisfies:** `responses-route-split` → "All existing tests SHALL pass without modification"; the global behavior-preservation constraint (`design.md` §1).
- **Work:** Run typecheck and the full test suite. Smoke-test the three endpoints (`/v1/responses`, `/v1/messages`, `/v1/chat/completions`) with the two verification prompts (`Hi`, `List all files in the current directory`) on `PORT=3001`.
- **Verify:** all tests pass with identical results; all three endpoints respond successfully to both prompts; stop the `PORT=3001` instance.
