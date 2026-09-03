# Implementation Plan — translation-fidelity (COM-525, Stage 2/Planner)

Stage 2 plan for the Coder (Stage 3). Turns the Architect's 17 `tasks.md` items
into ordered, file-cited, dependency-aware steps with exact execution types.
Task 0 is this planning task (done). Task 17 is the **Verifier's Stage 4** job
(`openspec validate` + 3-endpoint e2e smoke) and is **out of scope** for the
Coder. Every path below is repo-relative.

## Working-directory caveat

Work in the existing local working copy at `~/Codes/Agentic/llm-gateway` (capital
`A` in `Agentic`). The local tree is ahead of `origin` — **do NOT run
`multica repo checkout`** (it re-fetches from `origin` and clobbers local work).
Branch off the spec branch:

```
git checkout feat/translation-fidelity-spec   # current head: c9a9fb7
git checkout -b feat/translation-fidelity-impl
```

**No remote push.** Commit the plan + every implementation step locally only;
the plan artifact and the code live on the local branch.

## Local validation the Coder must run after each step

- `pnpm typecheck` — `tsc -p tsconfig.json --noEmit` (catches the type
  widening in steps 8/12 and the threading signatures).
- `pnpm test` — `vitest run` (the suite under `tests/`).
- `openspec validate translation-fidelity --strict` — must stay PASS as the
  change artifacts are not edited by the Coder (spec artifacts are Stage 1,
  closed at COM-524).

Task 17 (3-endpoint smoke on `PORT=3001` against `/v1/responses`,
`/v1/messages`, `/v1/chat/completions` with prompts `Hi` and
`List all files in the current directory`) is the **Verifier's Stage 4** job —
the Coder does NOT run the e2e smoke.

## Architecture facts the steps depend on

The Coder needs these four facts before touching code; they are verified
against the working tree at `c9a9fb7`.

**F1 — `upstreamSurface` is already in scope at the translator call sites.**
`responsesSurface.translatorsFor(upstreamSurface)` (`src/routes/responses.ts:816`)
receives the model's `UpstreamSurface` as its argument. The two Responses pivot
branches that call `buildChatCompletionRequest` (`responses.ts:835` for the
`chat-completions` target; `responses.ts:849` for the `anthropic-messages`
fallback) and the one diagonal branch (`responses.ts:821`, `responses` target =
passthrough) are all *inside* that closure — so `upstreamSurface` is a free
variable each can close over. This means task 1 (thread `targetUpstreamSurface`)
needs no pipeline change: thread it as an options arg into
`buildChatCompletionRequest` from the closure, not through `Surface`/the
pipeline. (The `responses`-native diagonal returns a passthrough object and must
NOT receive the reject/drop logic.)

**F2 — `buildChatCompletionRequest` has no options parameter today.**
Signature is `buildChatCompletionRequest(request: ResponseRequest)` at
`src/translation/request.ts:391`. Step 1 widens it to
`buildChatCompletionRequest(request, options?)` where `options` carries
`targetUpstreamSurface?: UpstreamSurface`. The CC-pivot call sites pass it; the
reverse translator `buildResponsesRequestFromChatCompletion` (`request.ts:552`)
is a *different* function (CC→Responses, the other direction) and is unchanged.

**F3 — `tool_choice` threading piggybacks on `buildTranslationOptions`.**
`responsesSurface.buildTranslationOptions` (`responses.ts:563`,
`buildTranslationOptions(parsed, publicModel): TranslationOptions`) already
builds the `opts` object threaded into `responseFromCanonical`. It currently
copies `temperature`/`top_p`/`model` from the parsed `ParsedResponseRequest`
only. Step 10 adds `tool_choice` there — capture `parsed.tool_choice` (already a
field on `ParsedResponseRequest`/`ResponseRequest`) into the options. The two
`translateChatCompletionResponse(response, opts)` call sites at `responses.ts:837`
and `responses.ts:851` already receive `opts` from this builder, so threading
the new field through `ResponseTranslationOptions` lands fidelity at both sites
with one edit. (The `anthropic-messages`-target fallback at `:851` uses the same
`buildChatCompletionRequest` + `translateChatCompletionResponse` pair — also
covered, because its response translator is the same CC→Responses function.)

**F4 — `RouteError(400, msg, details?)` is how 400s render.**
`RouteError` (`src/errors.ts:48`) takes `(statusCode, message, details?)`; its
`details` object is spread at the top level of the gateway error body by
`classifyError` + the format builders in `src/routes/error-senders.ts`. So a
reject-400 from the translator throws `new RouteError(400, "... reasoning is
not supported on the chat-completions pivot path.", { field: "reasoning" })` and
it renders correctly in the Responses error envelope. The translator must
import `RouteError` (currently only the route layer does) — or, to keep the
translator layer free of route dependencies, throw a plain `Error` and let the
call site's existing `try/catch → RouteError(400, …)` wrapper (`responses.ts`
does this for the Anthropic request translator at `:894`/`:912`) convert it. Step
2/3 picks the wrapper approach to match the established pattern (the
`buildChatCompletionRequestFromAnthropic` call sites wrap throw→RouteError at
`responses.ts:894` and `:912`); the same wrapper must be added around the two CC
call sites at `:835` and `:849` if not already present.

## CC↔Responses finish-reason enumeration — new module vs. inline (task 5)

**Decision: new module `src/translation/finish-reasons.ts`.**

Justification:
- The Anthropic direction already houses its finish-reason maps inline in
  `src/translation/anthropic/response.ts` (`mapFinishReason` at `:48`,
  `mapAnthropicStopReasonToChat` at `:164`). Those maps are `private`/local to
  the Anthropic module and not exported — they cannot be reused for the
  Responses direction without leaking the Anthropic type surface.
- The Responses-direction maps (`mapChatFinishReasonToResponsesStatus`,
  `mapResponsesStatusToChatFinishReason`) are a *different* mapping table (CC ↔
  Responses `status`, not CC ↔ Anthropic `stop_reason`) and will be unit-tested
  per table value in step 16. A dedicated module gives that test a stable import
  surface (`import { mapChatFinishReasonToResponsesStatus } from
  "../translation/finish-reasons.js"`) without coupling the test to the full
  `response.ts` translator.
- Keeping it standalone matches the "pure function of inputs" discipline the
  design doc sets for translators: the map is a leaf utility with no
  dependencies, so extracting it is zero-cost and improves testability.
- `ResponseTranslationOptions` stays in `response.ts`; only the two map
  functions live in the new module. This is `new_file` for step 5.

## Every call site of `translateChatCompletionResponse` (task 10 fidelity)

Required enumeration so `tool_choice` threading is not partial (spec: "fidelity
is not partial"):

| # | File:line | Context | Threaded via |
|---|---|---|---|
| 1 | `src/routes/responses.ts:837` | `chat-completions` target, `responsesSurface.translatorsFor("chat-completions").responseFromCanonical` | `opts` from `buildTranslationOptions` (F3) |
| 2 | `src/routes/responses.ts:851` | `anthropic-messages` target (cross-family CC-pivot fallback), same surface | `opts` from `buildTranslationOptions` (F3) |

Both are inside `responsesSurface.translatorsFor`. Both already receive `opts`
from `buildTranslationOptions`; step 10's single edit to that builder covers
both. **No other call site exists** (grep confirms only `response.ts:210`
definition + the two route invocations). The reverse
`translateResponsesResponseToChatCompletion` (`response.ts:296`) is invoked at
`responses.ts:970` (the Chat-Completions *client* surface targeting a
`responses`-native upstream) — it does **not** emit `tool_choice` on a CC
response body (CC `finish_reason` has no `tool_choice` field), so it needs no
threading. Step 10 is therefore complete after the one `buildTranslationOptions`
edit plus the step-8 type widening.

## Implementation steps

### Step 1 — Thread `targetUpstreamSurface` into `buildChatCompletionRequest` (task 1)

**Files:** `src/translation/request.ts` (`buildChatCompletionRequest` at `:391`);
`src/routes/responses.ts` (the two CC-pivot call sites at `:835` and `:849`).
**execution_type:** modify. **depends_on:** null.

- Add an options bag to `buildChatCompletionRequest`:
  `buildChatCompletionRequest(request: ResponseRequest, options?: { targetUpstreamSurface?: UpstreamSurface }): ChatCompletionRequest`.
  Import `UpstreamSurface` from `../config.js`.
- The two call sites in `responsesSurface.translatorsFor` close over `upstreamSurface` (F1) — pass
  `buildChatCompletionRequest({ ...parsed, model: upstreamModel }, { targetUpstreamSurface: upstreamSurface })`.
  The `responses`-native diagonal branch (`:821`) returns a passthrough object and is unchanged.
- Do NOT add reject/drop logic yet — this step only threads the value so steps 2–4 can branch on it.
- Add a `try/catch → new RouteError(400, err.message, { field: … })` wrapper at `:835` and `:849`
  if not present (mirror the existing wrapper at `:894`/`:912` for the Anthropic translator). The
  `details.field` is set per-step in 2/3 (the translator throws a structured message; the wrapper
  carries the field name). Decide the field-name transport: prefer throwing a small typed error
  carrying `{ field }` so the wrapper can read it, OR encode the field name in the error message and
  have the wrapper set `details: { field: <extracted> }`. Pick the typed-error approach for clarity.

### Step 2 — Reject `reasoning` (CC target) / log+drop (Anthropic target) (task 2)

**Files:** `src/translation/request.ts`. **execution_type:** modify. **depends_on:** 1.

- In `buildChatCompletionRequest`, after parsing `request` and before returning, when
  `request.reasoning !== undefined`:
  - `targetUpstreamSurface === "chat-completions"` → throw the typed 400 error with
    `field: "reasoning"`, message `"reasoning is not supported on the chat-completions pivot path."`.
  - `targetUpstreamSurface === "anthropic-messages"` → `log.warn({ field: "reasoning",
    upstreamSurface: "anthropic-messages", note: "thinking-budget mapping deferred" },
    "responses field has equivalent on target but mapping is deferred; dropping")` and omit the
    field (do NOT add it to `payload` — it never was added, so this is the no-op + log).
  - `targetUpstreamSurface === "responses"` or `undefined` → no-op (diagonal; the field flows
    through the passthrough translator, not this function).
- `log` is not in the translator today; thread it through the same options bag
  (`options?: { targetUpstreamSurface?; log? }`) from the route layer, OR import the shared logger
  if one exists. Prefer threading `log` via the options bag (keeps the translator a pure function of
  inputs, per design.md). The route layer has `log` in scope (it is passed to `createRequestPipeline`).

### Step 3 — Reject `include` (CC target) / log+drop (Anthropic target) (task 3)

**Files:** `src/translation/request.ts`. **execution_type:** modify. **depends_on:** 1.

- Same shape as step 2, for `request.include`: 400 with `field: "include"` on `chat-completions`;
  log+drop on `anthropic-messages`; no-op on `responses`/undefined.

### Step 4 — Log + drop `store` on both cross-surface targets (task 4)

**Files:** `src/translation/request.ts`. **execution_type:** modify. **depends_on:** 1.

- When `request.store !== undefined` and `targetUpstreamSurface` is `chat-completions` OR
  `anthropic-messages`: `log.warn({ field: "store", value: request.store, upstreamSurface },
  "responses field has no pivot equivalent; dropping")`. `store` is never copied to `payload` (it is
  not a `ChatCompletionRequest` field), so this is the log + no-op. No-op on `responses`/undefined.

### Step 5 — New CC↔Responses finish-reason module (task 5)

**Files:** `src/translation/finish-reasons.ts` (new). **execution_type:** new_file. **depends_on:** null (parallelizable with 1–4).

- Export `mapChatFinishReasonToResponsesStatus(finishReason: string | null): ResponsesStyleResponse["status"]`
  and `mapResponsesStatusToChatFinishReason(status: ResponsesStyleResponse["status"], hasToolCalls: boolean): string`.
- Implement the design.md mapping tables verbatim:
  - CC→Responses: `stop`→`completed`, `length`→`incomplete`, `tool_calls`→`completed`,
    `content_filter`→`incomplete`, `stop_sequence`→`incomplete`, `null`/unknown→`completed`.
  - Responses→CC: `completed` + hasToolCalls→`tool_calls`, `completed` + no tools→`stop`,
    `incomplete`→`length`, `failed`→`stop`, `in_progress`→`stop`.
- Unknown CC values default to `completed` (forward-compat, no throw). Unknown Responses `status`
  values default to `stop`.

### Step 6 — Apply the enumeration in the forward Responses output (task 6)

**Files:** `src/translation/response.ts` (`translateChatCompletionResponse` at `:210`, the
`status: "completed"` literal at `:255`). **execution_type:** modify. **depends_on:** 5.

- Import `mapChatFinishReasonToResponsesStatus` from `./finish-reasons.js`.
- The forward builder already captures `finishReason` per choice in `normalizeChoice` (`:191`).
  Derive the overall response `status` from the mapped finish reason of the (first) choice instead of
  the hardcoded `"completed"`. Decision: if any choice's mapped status is `incomplete`, the response
  status is `incomplete`; otherwise `completed`. (Matches the table: `length`/`content_filter`/
  `stop_sequence` → `incomplete`.)
- Replace `status: "completed"` at `:255` with the mapped value. Keep `:259` `tool_choice` untouched
  (step 9 handles it).

### Step 7 — Apply the enumeration in the reverse Responses→CC translator (task 7)

**Files:** `src/translation/response.ts` (`translateResponsesResponseToChatCompletion` at `:296`,
the `finishReason` derivation at `:343`). **execution_type:** modify. **depends_on:** 5.

- Import `mapResponsesStatusToChatFinishReason`.
- Replace `const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";` (`:343`) with
  `mapResponsesStatusToChatFinishReason(response.status, toolCalls.length > 0)`. The map already
  preserves `tool_calls` when `hasToolCalls` (step 5 table), so the override is folded in.

### Step 8 — Widen `ResponseTranslationOptions.tool_choice` + the output type (task 8)

**Files:** `src/translation/response.ts` (`ResponseTranslationOptions` at `:9`, add
`tool_choice?: ResponsesToolChoice`); `src/contracts.ts` (`ResponsesStyleResponse.tool_choice` at
`:59`, widen `string` → `ResponsesToolChoice`). **execution_type:** modify. **depends_on:** null (parallelizable).

- Import `ResponsesToolChoice` into `response.ts`. Add `tool_choice?: ResponsesToolChoice` to
  `ResponseTranslationOptions`.
- In `contracts.ts`, change `tool_choice: string` (`:59`) to `tool_choice: ResponsesToolChoice`.
  `ResponsesToolChoice` is defined at `contracts.ts:75`.
- Add a type-level test (step 16) that the object variant
  `{ type: "function"; name: string }` round-trips without string coercion (a compile-time
  `satisfies ResponsesToolChoice` check).

### Step 9 — Emit the threaded `tool_choice` in the Responses output (task 9)

**Files:** `src/translation/response.ts` (`translateChatCompletionResponse` at `:259`).
**execution_type:** modify. **depends_on:** 8.

- Replace `tool_choice: hasToolCalls ? "auto" : "none"` (`:259`) with:
  `tool_choice: options.tool_choice ?? (hasToolCalls ? "auto" : "none")`.
  When `options.tool_choice` is present, emit it verbatim (the widened type from step 8 lets the
  object form serialize correctly). When absent, fall back to the prior behavior (unthreaded callers
  unaffected).

### Step 10 — Thread `tool_choice` at the call site(s) (task 10)

**Files:** `src/routes/responses.ts` (`buildTranslationOptions` at `:563`).
**execution_type:** modify. **depends_on:** 8, 9.

- In `buildTranslationOptions(parsed, publicModel)`, after the `temperature`/`top_p` blocks, add:
  `if (parsed.tool_choice !== undefined) { options.tool_choice = parsed.tool_choice; }`.
  `parsed` is `ParsedResponseRequest`, which extends `ParsedRequest` (`tool_choice?: unknown`) —
  narrow to `ResponsesToolChoice` (the parsed value is already validated by `parseResponseRequest`;
  cast or run through the existing `normalizeToolChoice` if validation is not yet done at parse time).
- This single edit covers both call sites (`responses.ts:837` and `:851`) via F3. Verify both receive
  `opts` from this builder (they do).

### Step 11 — Make `thinking` delta drops observable (task 11)

**Files:** `src/translation/anthropic/stream.ts` (`handleEvent`, `content_block_delta` case at
`:680`, the skip comment at `:711`). **execution_type:** modify. **depends_on:** null (parallelizable).

- Add a `private thinkingDroppedLogged = false` field to the translator class.
- In the `content_block_delta` case, before the final `return []` for unknown delta types (`:711`),
  add an explicit branch: when `deltaType` is `thinking` / `thinking_delta` / `signature_delta`, if
  `!this.thinkingDroppedLogged`, emit `log.warn({ deltaType: "thinking", blockIndex: event.index },
  "anthropic thinking delta has no chat-completions equivalent; dropping")` and set the guard true;
  then `return []`. Non-thinking unknown delta types stay silent (no log).
- `log` must be available on the translator instance. Check the constructor — if the translator does
  not currently receive `log`, thread it via the translator's options (the stream translator is
  constructed in `responses.ts` `streamFromCanonical` closures which have `log` in scope). Prefer
  the same options-bag pattern as step 2.

### Step 12 — Extend `AnthropicImageSource` to a discriminated union (task 12)

**Files:** `src/contracts.ts` (`AnthropicImageSource` at `:216`).
**execution_type:** modify. **depends_on:** null (parallelizable).

- Widen `AnthropicImageSource` from `{ type: "base64"; media_type; data }` to a union:
  `| { type: "base64"; media_type: string; data: string } | { type: "url"; url: string }`.
- This is a pure type change; `tsc` will flag any consumer that assumed `type === "base64"` exhaustively.

### Step 13 — Accept `http(s)` image URLs in the CC→Anthropic reverse translator (task 13)

**Files:** `src/translation/anthropic/request.ts` (`chatContentPartToAnthropicBlocks` at `:689`,
`dataUrlToAnthropicImageSource` at `:674`). **execution_type:** modify. **depends_on:** 12.

- In `chatContentPartToAnthropicBlocks` (`:689`), before calling `dataUrlToAnthropicImageSource`,
  detect the URL scheme of `part.image_url.url`:
  - `data:` → existing base64 path (`dataUrlToAnthropicImageSource`).
  - `http:` / `https:` → return `[{ type: "image", source: { type: "url", url: part.image_url.url } }]`.
  - Otherwise (not a data URL and not a valid http(s) URL) → throw the typed 400 error with
    `field: "image_url"`, message identifying the malformed image URL.
- Validate URL well-formedness for the `http(s)` branch (use `URL` constructor; catch → 400).
- The 400 wrapper (step 1 / F4) renders it. The CC→Anthropic request translator is invoked at
  `responses.ts:894`/`:912` (Anthropic surface) and the chat-completions surface's
  `buildAnthropicRequestFromChatCompletion` call site — confirm the wrapper covers both.

### Step 14 — Round-trip the `url` source in the forward Anthropic→CC translator (task 14)

**Files:** `src/translation/anthropic/request.ts` (`imageBlockToChatPart` at `:282`, and
`toDataUrl` at `:131` which currently assumes base64). **execution_type:** modify. **depends_on:** 12.

- In `imageBlockToChatPart` (`:282`), handle the union: if `block.source.type === "url"`, return
  `{ type: "image_url", image_url: { url: block.source.url } }`; if `type === "base64"`, keep the
  existing `toDataUrl` path.
- `toDataUrl` (`:131`) must narrow to `source.type === "base64"` before reading `media_type`/`data`
  (it now receives a union). Throw or skip for the `url` variant — but `imageBlockToChatPart`
  should branch before calling it, so `toDataUrl` only ever sees the base64 variant.

### Step 15 — Confirm reject-400 errors render in the Responses error envelope (task 15)

**Files:** `src/routes/responses.ts` (the `try/catch` wrappers at `:835`, `:849` from step 1; and
the existing wrappers at `:894`, `:912` for step 13). **execution_type:** modify. **depends_on:** 1, 2, 3, 13.

- Verify the wrapper sets `details: { field: <field-name> }` so the body identifies the unsupported
  field (spec scenario: "the error body SHALL identify `reasoning`/`include` as the unsupported
  field"). Confirm `sendRouteError` (`src/routes/error-senders.ts`) spreads `details` at the top
  level of the gateway body (it does, via `classifyError`). No new error renderer — reuse the
  existing surface convention.

### Step 16 — Tests for all seven requirements (task 16)

**Files:** `tests/response-translation.test.ts` (extend), `tests/anthropic-translation.test.ts`
(extend), `tests/cross-surface-translation.test.ts` (extend), and new
`tests/finish-reasons.test.ts` for the step-5 module. **execution_type:** new_file (finish-reasons
test) + modify (extend the three existing suites). **depends_on:** 1–14.

- `tests/finish-reasons.test.ts` (new): forward + reverse table coverage — every row of the design
  mapping tables, including unknown→default and the `tool_calls`-with-tools → `completed` /
  `completed`+tools → `tool_calls` override.
- `tests/response-translation.test.ts` (extend): `status` derived from `finish_reason`
  (`length`/`content_filter`/`stop_sequence` → `incomplete`; `tool_calls` with tools → `completed`);
  reverse `incomplete` → `length`; `tool_choice` threading — required, named-function (object, no
  string coercion), auto/none fallback when unthreaded; the type-level test for the object variant.
- `tests/anthropic-translation.test.ts` (extend): `thinking` log-once + drop (assert exactly one
  `log.warn` across a multi-delta thinking stream, and zero on a non-thinking stream); remote
  `https://` URL passthrough → `{ type: "url", url }` source; malformed image string → 400; `data:`
  URL still maps to base64; `url` source round-trips to CC `image_url`.
- `tests/cross-surface-translation.test.ts` (extend): reject `reasoning`/`include` on the CC pivot
  path (400 with `field`); log+drop `store` on both cross-surface targets; passthrough (no reject,
  no drop) on the Responses-native diagonal.
- Prefer behavior/integration tests per the global testing rules; assert on the rendered response
  status code + body where the route layer is exercised.

## Risks

- **Reject-400 is a breaking change** for clients that today send `reasoning`/`include` to a
  chat-completions-native model and get a silent 200. Intended honesty gain; fires only on the
  cross-surface pivot, not the diagonal. Flag for release notes.
- **`log` threading** into `buildChatCompletionRequest` (step 2) and the stream translator (step 11)
  changes two translator signatures. If a caller does not thread `log`, the log+drop paths must
  degrade to a no-op (not a throw) — guard with `options.log?.warn(...)`.
- **`tool_choice` threading is incremental but safe** — the unthreaded fallback preserves today's
  `auto`/`none`. Full fidelity requires the single `buildTranslationOptions` edit (step 10) which
  covers both call sites; no partial path remains.
- **`finish_reason` unknown values** map to `completed`/`stop` (no throw) — a new upstream finish
  reason degrades gracefully rather than 500s. Accepted forward-compat.
- **Many-to-one reverse asymmetry** (`incomplete` → `length`, cannot recover `content_filter`) is
  accepted for v1; the forward map still emits `content_filter` → `incomplete` so a future
  `incomplete_details` sub-field has the value to carry. Do not "fix" this in v1.
- **`thinking` log flooding** — the once-per-stream guard is mandatory; a thinking stream emits
  many `thinking_delta` events.
- **`AnthropicImageSource` union** widens a type that `toDataUrl` (`:131`) assumed was base64-only;
  step 14 must branch before the base64 access or `tsc` fails (which is the desired safety).

## Open questions

- Should `include` 400 on the Anthropic-Messages target too (strict symmetry), or stay log+drop
  (the design's v1 call)? design.md flags this as an open question; the plan follows the design's
  v1 decision (log+drop on Anthropic). The Orchestrator may want to confirm.
- Should the `store` boolean value appear in the `log.warn`, or be omitted for strict consistency
  with the "names and count only" unknown-field rule? design.md logs the boolean (justified: single
  primitive, no sensitive payload); the plan follows the design. The Orchestrator may want to confirm.

## Handoff

- Branch `feat/translation-fidelity-impl` off `feat/translation-fidelity-spec` (head `c9a9fb7`).
- Plan artifact: `openspec/changes/translation-fidelity/impl-plan.md` (this file), committed locally.
- **No remote push.**
- The Coder executes steps 1–16 in dependency order (steps 1→2→3→4; 5→6→7; 8→9→10; 11; 12→13→14;
  15; 16 last). Parallelizable groups: {1, 5, 8, 11, 12} have no inter-dependencies.
- Task 17 (Stage 4: `openspec validate --strict` + 3-endpoint e2e smoke) is the **Verifier's** job.
- Local validation after each step: `pnpm typecheck && pnpm test && openspec validate translation-fidelity --strict`.
