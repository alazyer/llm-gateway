# Implementation Plan — maintainability-route-split-dedupe

> **Stage 2 (Planner) handoff to Stage 3 (Coder).** This plan turns the 13
> spec tasks (A1–A2, B1–B5, C1–C4, D1–D2) into an ordered, dependency-aware
> recipe. It is the executable counterpart to `tasks.md` / `design.md`; where
> this plan and the spec disagree on a line number, **the line numbers below
> are the verified-against-source values** (see §"Source-line reconciliation").
>
> **Hard constraint (unchanged):** every change is a mechanical extraction or
> deduplication with no logic change. The acceptance gate is the existing test
> suite (`pnpm test`) passing with identical results plus `pnpm typecheck`
> clean — after **every** step, not just at the end. That per-step green gate
> is what makes a regression bisect to one module.

## Working directory & branch

- Work directly in the existing local working copy at `~/Codes/Agentic/llm-gateway`
  (capital `A` in `Agentic`). **Do NOT run `multica repo checkout`** — it
  re-fetches from `origin`, which sits behind the local work.
- Current branch: `spec/maintainability-route-split-dedupe` (HEAD `023ed99`,
  Stage 1 artifacts). The Coder may either continue on this branch or cut
  `feat/maintainability-impl` off it. Either way: **local commit only, NO remote push.**
- Spec change `maintainability-route-split-dedupe` validates clean today
  (`openspec validate maintainability-route-split-dedupe` → valid). Re-run
  `openspec validate maintainability-route-split-dedupe` at the end as a
  final guard; the spec artifacts are not edited by this plan.

## Source-line reconciliation (verified against HEAD `023ed99`)

The spec's symbol-to-line citations were spot-checked against the source. Four
divergences were found; the Coder must use the values below, not the spec's:

1. **`responses.ts` `isRecord` import** is at line **62** (inside the import
   block L57–70), not L59. (Line 59 is `createCopilotChatCompletionStream`.)
   Relevant to B5/D2: if `responses.ts` re-imports `isRecord`, update L62.
2. **`responses.ts` `withPerCallSettings`** spans L691–728 *including its
   JSDoc* (the `function` signature is L704). It **stays** in `responses.ts`;
   cited for completeness so the Coder does not accidentally extract it.
3. **A2 sites vs B3 seams are two different sets** — the spec conflated them:
   - **A2 — the four SSE-header replacement sites** (the 4-line
     `setSseHeaders(reply.code(200)).header("cache-control",…).header("connection",…).header("x-accel-buffering","no")`
     blocks): `request-pipeline.ts:884`, `:932`, `:1081`, and `responses.ts:1003`.
     These are the only four call sites of the inline block. There are **three**
     in `request-pipeline.ts`, **one** in `responses.ts`.
   - **B3 — the four copilot import-rewiring seams** (call sites of functions
     B3 moves out): `request-pipeline.ts:856` (`getCopilotProxyModelOrThrow`),
     `:880` (`dispatchCopilotProxyRequest`), `:899` (`createCopilotChatCompletionStream`),
     `:903` (`collectCopilotCompletion`). These are ordinary statements, **not**
     header sites; after B3 they import from `./copilot-proxy-adapter.js`.
4. **The C3 header-casing "delta" is comment-only, not code.** All three
   clients already emit `"X-Request-ID"` (capital `D`) in the actual header
   assignment (`chat-completions-client.ts:179`, `responses-client.ts:183`,
   `messages-client.ts:192` — verified identical). The lowercase-d
   `"X-Request-Id"` survives **only in JSDoc comments** (`responses-client.ts:49`,
   `messages-client.ts:49`, `messages-client.ts:181`). So the spec/design's
   "one externally observable delta" is in fact **zero** emitted-byte change;
   C3's job is to route the assignment through the shared `REQUEST_ID_HEADER`
   constant (no-op) and fix the stale comments. The Coder must **not** go
   looking for a casing flip in code — there is none. This strengthens the
   behavior-preservation guarantee: the whole change has no externally
   observable delta at all.

All other cited line ranges in the spec were verified accurate (responses.ts =
1319 lines; request-pipeline.ts = 1161 lines; shared.ts = 127 lines;
transport.ts = 285 lines; the three upstream clients = 255/258/266 lines; every
`create*`/`parse*`/predicate/type-guard range matches).

## Verify gate (applies after EVERY step)

After each step below, the Coder runs — and the step is not done until both are
green:

```
pnpm typecheck      # tsc -p tsconfig.json --noEmit
pnpm test           # vitest run (tests/**/*.test.ts)
```

Because `responses.ts` and the upstream clients were just touched by
improvements #3 (upstream-surface) and #4 (translation-fidelity), the Coder
must additionally confirm the relevant pinning suites are green after each
Phase B step (touched `responses.ts`) and each Phase C step (touched a client):

- **After every Phase B step** — `tests/cross-surface-translation.test.ts`,
  `tests/response-translation.test.ts`, `tests/request-translation.test.ts`,
  `tests/anthropic-translation.test.ts`, `tests/unknown-field-mode-passthrough.test.ts`,
  `tests/request-pipeline.test.ts`, `tests/copilot-proxy-*.test.ts`.
- **After every Phase C step** — `tests/chat-completions-client-per-request.test.ts`,
  `tests/responses-client.test.ts`, `tests/messages-client.test.ts`,
  `tests/upstream-error-rendering.test.ts`, `tests/upstream-resilience.test.ts`,
  `tests/chat-error-classification.test.ts`.

`pnpm test` runs the whole suite, so these are covered automatically; they are
called out here as the **regression witnesses** for the #3/#4 behavior the
extraction must not disturb.

Each step's `depends_on` is the prior step's green gate (step N depends on step
N−1), because a regression must bisect to exactly one step.

---

## Phase A — Debt 2 isolated SSE-header helper (lowest risk)

### Step 1 (Task A1) — Add `setStreamingHeaders(reply)` to `src/shared.ts`
- **execution_type:** `modify` (new function added to existing file)
- **files:** `src/shared.ts` (add `setStreamingHeaders` alongside the existing
  `setSseHeaders` at L66–68).
- **work:** Add
  ```ts
  export function setStreamingHeaders(reply: FastifyReply): FastifyReply {
    return setSseHeaders(reply.code(200))
      .header("cache-control", "no-cache, no-transform")
      .header("connection", "keep-alive")
      .header("x-accel-buffering", "no");
  }
  ```
  Import `FastifyReply` if not already imported. Leave `setSseHeaders` intact —
  `ai-chat.ts` still uses it without the extra three headers.
- **verify gate:** typecheck + tests green. Helper is unused (call sites land in
  step 2), so the suite is a pure no-op regression check.
- **depends_on:** null

### Step 2 (Task A2) — Replace the four inline SSE blocks with `setStreamingHeaders(reply)`
- **execution_type:** `modify`
- **files:** `src/routes/request-pipeline.ts` (sites at **L884, L932, L1081**),
  `src/routes/responses.ts` (site at **L1003**).
- **work:** At each of the four sites, replace the 4-line
  `setSseHeaders(reply.code(200)).header("cache-control",…).header("connection",…).header("x-accel-buffering","no")`
  block with a single `setStreamingHeaders(reply)`. Update the import in each
  file to bring in `setStreamingHeaders` from `../shared.js` (alongside the
  existing `setSseHeaders` import — keep `setSseHeaders` only if still used).
- **verify gate:** typecheck + tests green. The four paths emit byte-identical
  headers (scenario: "The shared helper sets the exact same headers").
- **depends_on:** ["1"]

---

## Phase B — Debt 1 leaf-module extractions (mechanical verbatim cut-paste)

> Each extraction: move the symbols **verbatim** (no rewrite), add the imports
> the symbols need, flip the source file to import from the new module,
> re-export for backward compat where external consumers import from the old
> path. typecheck + tests after each. Leaf-first order so each step is green
> on its own.

### Step 3 (Task B1) — Create `src/routes/request-parsers.ts`
- **execution_type:** `new_file`
- **files:** `src/routes/request-parsers.ts` (new); `src/routes/responses.ts` (modify — drop the moved symbols, import them from `./request-parsers.js`).
- **moved from `responses.ts`:** `metadataValueSchema` (L72), `requestBodySchema` (L74–91); type aliases `ParsedResponseRequest` (L148), `ParsedAnthropicMessagesRequest` (L149–151), `ParsedChatCompletionsRequest` (L152–154); `parseResponseRequest` (L426–523), `parseAnthropicMessagesRequest` (L525–546), `parseChatCompletionsRequest` (L548–582), `wrapFieldErrors` (L584–601), `buildTranslationOptions` (L603–631); predicates `hasUsableInput` (L1148–1169), `hasUsableInputItemContent` (L1171–1177), `hasUsableMessageContent` (L1179–1190), `hasAnthropicVersionHeader` (L1192–1197), `getStatusFilter` (L1199–1206), `formatZodError` (L1208–1215); type guards `isResponseInput` (L1217–1223), `isResponseInputItem` (L1225–1246), `isResponseMessageItem` (L1248–1266), `isResponsesTool` (L1268–1276), `isResponseContentPart` (L1278–1310), `isResponseRole` (L1312–1319).
- **imports to pull into the new module:** `zod`; contract types (`ResponseRequest`, `AnthropicMessagesRequest`, `ChatCompletionRequest`, `ResponseInput*`, `ResponsesToolChoice`); `RouteError`/`TranslatorFieldError`; `TranslationOptions` (from `./request-pipeline.js` — acyclic: parsers → pipeline-types is one direction; `request-pipeline.ts` does not import parsers).
- **verify gate:** typecheck + tests green; `responses.ts` imports parsers from `./request-parsers.js`. Confirm the #3/#4 translation-fidelity + cross-surface suites still green.
- **depends_on:** ["2"]

### Step 4 (Task B2) — Create `src/routes/model-records.ts`
- **execution_type:** `new_file`
- **files:** `src/routes/model-records.ts` (new); `src/routes/responses.ts` (modify — drop moved symbols, import from `./model-records.js`).
- **moved from `responses.ts`:** `ModelRecord` (L93–126), `AnthropicModelRecord` (L128–138), `intersectChainModalities` (L167–184), `createModelRecord` (L186–225), `createCopilotModelRecord` (L227–266), `createChainModelRecord` (L268–310), `getAllModelRecords` (L312–318), `filterModelRecords` (L320–326), `createModelsList` (L328–336), `createAnthropicModelRecord` (L338–351), `createAnthropicCopilotModelRecord` (L353–363), `createAnthropicChainModelRecord` (L365–377), `createAnthropicModelsList` (L379–391).
- **imports to pull in:** `GatewayModelConfig`, `ModelChainConfig`, `RegisteredCopilotProxyModel`, `AppConfig`.
- **verify gate:** typecheck + tests green; `responses.ts` imports model records from `./model-records.js`; model-listing/model-modalities suites green.
- **depends_on:** ["3"]

### Step 5 (Task B3) — Create `src/routes/copilot-proxy-adapter.ts`
- **execution_type:** `new_file`
- **files:** `src/routes/copilot-proxy-adapter.ts` (new); `src/routes/request-pipeline.ts` (modify — drop moved symbols, import them from `./copilot-proxy-adapter.js`).
- **moved from `request-pipeline.ts`:** `getAllowedCopilotPrefixes` (L263–265), `isAllowedCopilotProxyModel` (L267–269), `getCopilotProxyModelOrThrow` (L296–314), `buildCopilotProxyRequest` (L316–368), `dispatchCopilotProxyRequest` (L370–387), `translateCopilotUsage` (L389–401), `getCopilotErrorStatus` (L403–407), `collectCopilotCompletion` (L409–481), `createCopilotChatCompletionChunk` (L483–539), `createCopilotChatCompletionStream` (L541–563), `normalizeCopilotMaxTokens` (L699–705).
- **seams to rewire in `request-pipeline.ts`** (import from `./copilot-proxy-adapter.js`): the four call sites at **L856** (`getCopilotProxyModelOrThrow`), **L880** (`dispatchCopilotProxyRequest`), **L899** (`createCopilotChatCompletionStream`), **L903** (`collectCopilotCompletion`). Note `responses.ts:59` also imports `createCopilotChatCompletionStream` — but per B4 it moves to `stream-helpers.ts`; for this step, point `responses.ts` at `./copilot-proxy-adapter.js` and let B4 re-point it at `./stream-helpers.js` (or, cleaner, leave `responses.ts`'s import resolved via the adapter now and adjust in B4). Either path is fine as long as typecheck stays green.
- **verify gate:** typecheck + tests green; `request-pipeline.ts` imports copilot functions from the adapter; copilot-proxy suites green.
- **depends_on:** ["4"]

### Step 6 (Task B4) — Create `src/routes/stream-helpers.ts`
- **execution_type:** `new_file`
- **files:** `src/routes/stream-helpers.ts` (new); `src/routes/responses.ts` (modify — drop moved stream symbols, import from `./stream-helpers.js`); `src/routes/request-pipeline.ts` (modify — drop the two stream-adapter functions, import from `./stream-helpers.js`).
- **moved from `responses.ts`:** `translateCopilotResponseStream` (L393–408), `translateCopilotAnthropicStream` (L410–424), `translateStream` (L633–649), `translateAnthropicStream` (L651–666), `translateWithStreamTranslator` (L668–689).
- **moved from `request-pipeline.ts`:** `createReadableStreamFromAsyncIterable` (L569–589), `readableStreamToAsyncIterable` (L712–729).
- **imports to pull in:** translator factories from `../translation/*`; `createCopilotChatCompletionStream` from `./copilot-proxy-adapter.js` (one direction — adapter does not import stream-helpers, no cycle); `TranslationOptions`; `CopilotProxyRequestHandle`.
- **verify gate:** typecheck + tests green; `responses.ts` and `request-pipeline.ts` import stream helpers from `./stream-helpers.js`; SSE/streaming suites (including `e2e-streaming-regression`) green.
- **depends_on:** ["5"]

### Step 7 (Task B5) — Slim `responses.ts` to the registration core
- **execution_type:** `modify`
- **files:** `src/routes/responses.ts`.
- **work:** Remove all extracted symbols (now imported from the four new modules). `responses.ts` retains only `ResponsesRoutesOptions` (L140–146), `withPerCallSettings` (L691–728 incl. JSDoc), and `responsesRoutes` (L730–1146: the plugin, the `getClient` cache, the three surface strategy objects `responsesSurface`/`anthropicSurface`/`chatCompletionsSurface`, handler closures, route registrations). Re-export any symbol external consumers previously imported from `responses.ts` (e.g. `createModelsList`, `createAnthropicModelsList`, `RouteError`) from the new canonical modules, following the `error-senders.ts` precedent (`responses.ts:159` already re-exports `RouteError`/`GatewayError`). If `responses.ts:62` re-imports `isRecord`, leave it for D2.
- **verify gate:** typecheck + tests green; `responses.ts` line count drops from 1319 toward the registration core (~the L140–146 + L691–1146 band, minus nothing else). Full #3/#4 regression-witness suites green.
- **depends_on:** ["6"]

---

## Phase C — Debt 2 upstream-client deduplication (per-client so a regression bisects)

> Each step: introduce/extend the shared helpers in `transport.ts` (C1), then
> switch one client at a time (C2 → C3 → C4). Each client switch is isolated to
> one file. typecheck + tests after each.

### Step 8 (Task C1) — Add shared error-mapper + options/header helpers to `src/upstream/transport.ts`
- **execution_type:** `modify`
- **files:** `src/upstream/transport.ts` (add helpers; do not touch the existing `UpstreamHttpError` L86–98, `UpstreamTimeoutError` L112–117, `createSseReadableStream` L129–259).
- **work:** Add, after the existing exports:
  - `createUpstreamErrorMapper(deps)` — **Option A** from design §4.1. `deps` accepts `surface: string`, `logger?`, and the SDK error classes `{ timeoutErrorCtor, apiErrorCtor }` so `transport.ts` stays SDK-agnostic. Returns a `toUpstreamError(error, request, stream)` whose body is the ~65-line mapping currently triplicated — **timeout branch first** (`APIConnectionTimeoutError` → `UpstreamTimeoutError`, 504, MUST precede the `APIError` branch), then `APIError` branch (`error.constructor.name` preservation → `UpstreamHttpError` with `status ?? 502`), then catch-all `Error`. Per-surface log string interpolated from `surface`.
  - `resolveRequestOptions(options, instanceMaxRetries, instanceTimeoutMs)` — byte-identical to the per-client method.
  - `applyRequestId(requestOptions, requestId?)` + `const REQUEST_ID_HEADER = "X-Request-ID"` (capital `D`, matching what all three clients already emit).
- **verify gate:** typecheck + tests green. Helpers unused by clients yet (wiring lands in C2–C4); the suite is a no-op regression check.
- **depends_on:** ["7"]

### Step 9 (Task C2) — Switch `ChatCompletionsClient` to the shared helpers
- **execution_type:** `modify`
- **files:** `src/upstream/chat-completions-client.ts` (drop private `toUpstreamError` L182–254, `resolveRequestOptions` L141–165, `applyRequestId` L172–180; replace with delegation).
- **work:** Replace the three private members with a single
  `private readonly mapError = createUpstreamErrorMapper({ logger, surface: "/chat/completions", timeoutErrorCtor: APIConnectionTimeoutError, apiErrorCtor: APIError })`
  and delegate `resolveRequestOptions`/`applyRequestId` to the shared helpers. Pass the `openai` SDK error classes (already imported at L2). `X-Request-ID` header (L179) now flows through `REQUEST_ID_HEADER` — no casing change (already capital `D`).
- **verify gate:** typecheck + tests green; this client's error mapping, options resolution, and request-id header are byte-identical to before. Upstream-error-rendering / chat-error-classification suites green.
- **depends_on:** ["8"]

### Step 10 (Task C3) — Switch `ResponsesClient` to the shared helpers
- **execution_type:** `modify`
- **files:** `src/upstream/responses-client.ts` (drop private `toUpstreamError` L186–257, `resolveRequestOptions` L145–169, `applyRequestId` L176–184; replace with delegation).
- **work:** Same delegation as C2 with `surface: "/responses"` and the `openai` SDK error classes (imported at L2). Route the header assignment (L183) through the shared `REQUEST_ID_HEADER` constant.
  - **⚠ No emitted-byte delta.** The code already emits `"X-Request-ID"` (capital `D`); the spec/design's "header-casing normalization" target was based on a JSDoc comment, not code. C3 therefore has **zero** externally observable change. The only cleanup is updating the stale lowercase-d `X-Request-Id` *comments* (e.g. `responses-client.ts:49`) to match the constant. The Coder must not search for a casing flip in code — there is none.
- **verify gate:** typecheck + tests green; `responses-client` suite green; no emitted-header change (the RFC 9110 §5.1 no-op analysis in design §5 still holds, trivially — there is nothing to normalize in code).
- **depends_on:** ["9"]

### Step 11 (Task C4) — Switch `MessagesClient` to the shared helpers
- **execution_type:** `modify`
- **files:** `src/upstream/messages-client.ts` (drop private `toUpstreamError` L195–265, `resolveRequestOptions` L154–178, `applyRequestId` L185–193; replace with delegation).
- **work:** Same delegation with `surface: "/v1/messages"` and the `@anthropic-ai/sdk` error classes (imported at L2). Header (L192) routes through `REQUEST_ID_HEADER` — no casing change. Also fix the stale lowercase-d comments at L49 and L181.
- **verify gate:** typecheck + tests green; all three transports now share the helpers; `messages-client` / upstream suites green.
- **depends_on:** ["10"]

---

## Phase D — Debt 2 stream-driver consolidation + isRecord reconciliation

### Step 12 (Task D1) — Consolidate the four stream-driver generators behind `driveStreamTranslator`
- **execution_type:** `modify`
- **files:** `src/routes/stream-helpers.ts`.
- **work:** Add `driveStreamTranslator(source, translator)` (design §4.4 — modeled on the existing `translateWithStreamTranslator`): the push/flush loop `for await (chunk of source) { for (frame of translator.push(chunk)) yield frame; } for (frame of translator.flush()) yield frame;`. Rewrite the four named wrappers (`translateStream`, `translateAnthropicStream`, `translateCopilotResponseStream`, `translateCopilotAnthropicStream`) as thin wrappers that construct their translator + source and delegate. **Preserve call-site signatures** — `surface.copilotStreamTranslator` and the `onStream406` seam compile unchanged.
- **verify gate:** typecheck + tests green; the four wrappers yield identical SSE sequences to their pre-consolidation implementations (scenario: "The named wrappers produce identical SSE sequences").
- **depends_on:** ["11"]

### Step 13 (Task D2) — Rename the pipeline `isRecord` to `isRecordOrArray`
- **execution_type:** `modify`
- **files:** `src/routes/request-pipeline.ts` (definition L755; call site in `listUnknownResponsesTopLevelFields` L760; "Candidate 8" comment L749–754); `src/routes/responses.ts` (if L62 re-imports `isRecord`, update the import name).
- **work:** Rename the array-accepting variant (L755) to `isRecordOrArray`. Update its doc comment (drop the "follow-up" framing — state the array-acceptance is intentional for the Responses unknown-field scan, per design §4.5: `Object.keys` over an array yields index strings that never match `RESPONSES_ALLOWED_TOP_LEVEL_FIELDS`, so an array body is "no unknown top-level fields," unchanged). Update the one call site (L760). **Keep `shared.ts`'s strict `isRecord` (L8) unchanged.** If `responses.ts:62` imports the pipeline `isRecord`, re-point it to `isRecordOrArray`.
- **verify gate:** typecheck + tests green; `shared.ts` `isRecord` rejects arrays, `isRecordOrArray` accepts them, the Responses unknown-field scan behavior is unchanged; `unknown-field-mode-passthrough` suite green.
- **depends_on:** ["12"]

---

## Phase E — full-suite verification (final gate before handoff to Verifier)

### Step 14 (Task E1) — Full typecheck + test suite + `openspec validate`
- **execution_type:** `modify` (verification only — no code changes; this is the Coder's self-check before Stage 4)
- **files:** (no files; runs the gates)
- **work:** Run `pnpm typecheck` and `pnpm test` across the whole suite. Re-run `openspec validate maintainability-route-split-dedupe` to confirm the spec artifacts are still valid (they are not edited by this plan; this is a guard against accidental edits).
- **local e2e smoke (Coder runs once, on `PORT=3001`):** start `PORT=3001 pnpm dev`; send `Hi` and `List all files in the current directory` to each of `POST /v1/responses`, `POST /v1/messages`, `POST /v1/chat/completions`; confirm all six respond successfully; **stop the `PORT=3001` instance** (do not leave it running).
- **verify gate:** all tests pass with identical results; all three endpoints respond successfully to both prompts; openspec validates; no running `PORT=3001` instance left behind.
- **depends_on:** ["13"]
- **note:** The Stage 4 Verifier runs the 3-endpoint e2e smoke independently — this step is the Coder's own final gate, not the Verifier's.

## Local validation summary (Coder must run)

- `pnpm typecheck` — after every step (1–14).
- `pnpm test` — after every step (1–14); the Phase B/C regression-witness suites are the pinning check for #3/#4.
- `openspec validate maintainability-route-split-dedupe` — at step 14 (final guard).
- `PORT=3001 pnpm dev` 3-endpoint smoke — at step 14 (then stop it).

## Handoff notes

- **No remote push.** Local commit(s) only on `spec/maintainability-route-split-dedupe` (or a `feat/maintainability-impl` branch cut from it). Report the commit SHA + branch in the completion comment.
- **Zero externally observable delta.** The spec's one called-out delta (C3 header casing) is comment-only; all three clients already emit `X-Request-ID`. The whole change is behavior-preserving by construction.
- **The test suite is the gate.** Every moved function is copied verbatim, not rewritten; the factory preserves the exact `instanceof`-precedence and `constructor.name` logic; the stream-driver consolidation preserves the exact push/flush ordering.
- **No logic touch** to the surface strategy objects or `onStream406` — they stay inline in `responses.ts`; only their callees move to extracted modules.
- **Open decisions deferred to Coder** (no behavior impact, per design §9): whether `ResponsesRoutesOptions` stays in `responses.ts` (default: stays); whether `normalizeOptionalString` moves to `shared.ts` (default: leave in `request-pipeline.ts`); `getEffectiveRequestedModel`/`resolveModel` overlap is explicitly out of scope.
