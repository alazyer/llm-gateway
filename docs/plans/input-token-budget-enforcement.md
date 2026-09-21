# Plan — Enforce per-model input token budget (`max_input_tokens`)

## Context

`max_input_tokens` is a first-class model field — YAML schema (`src/config.ts:60`),
DB column (`src/db/migrations/008-model-context-window.ts`), admin CRUD
(`src/routes/admin.ts:87,636,684`), and resolved onto `GatewayModelConfig.maxInputTokens`
(`src/config.ts:308`, `src/runtime-config.ts:277`) — but it is **never enforced**.
A request whose input exceeds a model's context window is forwarded upstream verbatim:
the provider either rejects it (wasted round-trip + a confusing upstream error instead
of a clean 400) or silently truncates. This is a correctness and cost leak.

This plan closes that gap with a single gate in the shared request pipeline, before any
upstream call, covering all three surfaces (`/v1/responses`, `/v1/chat/completions`,
`/v1/messages`).

## Settled constraints (from audit — do not re-litigate)

- **Track:** Light (Planner → Coder → Verifier → Integration). This issue is Stage 1 (Planning).
- **SDD:** opt-in only; **skip the OpenSpec spec delta.** This is an additive guardrail, not a
  new capability. Produce this plan file only — no OpenSpec change proposal or spec artifacts.
- **Reuse `estimateAnthropicInputTokens`** (currently `src/translation/anthropic/request.ts:632`).
  Do NOT introduce a new tokenizer / tiktoken dependency.
- **Enforcement point:** after parse + model resolution in the direct-model branch of
  `src/routes/request-pipeline.ts` (after `selectedModel` is established, before
  `ctx.getClient` / the upstream call). Reject with `400` when the estimate exceeds
  `selectedModel.maxInputTokens`.
- **All three surfaces** share the pipeline body; a single gate covers all three.
- **Behavior-preserving** when `max_input_tokens` is absent (`maxInputTokens === null` → no gate;
  models without the field keep current behavior).

## Design

### The estimator and its input

`estimateAnthropicInputTokens(request: AnthropicMessagesRequest): number`
(`src/translation/anthropic/request.ts:632`) walks `system`, `messages`, and `tools`,
applying a whitespace/char heuristic (`countStringTokens`) plus a conservative base64-image
estimate. It returns a single integer estimate. It already backs the
`/v1/messages/count_tokens` handler (`src/routes/responses.ts:578`).

The estimator's input type is `AnthropicMessagesRequest`. The pipeline's `parsedRequest`
is surface-generic (`ParsedRequest`-shaped, `P extends ParsedRequest`), so the pipeline
core cannot feed it to the estimator directly — each surface speaks a different parsed shape
(`ResponseRequest`, `ChatCompletionRequest`, `AnthropicMessagesRequest`).

### Estimator reuse strategy (no duplication)

Keep `estimateAnthropicInputTokens` where it is (`src/translation/anthropic/request.ts`).
It is already imported by `src/routes/responses.ts` directly. **Do not** copy it into the
pipeline or into `src/shared.ts`.

Instead, expose per-surface estimation through the `Surface<P>` strategy, which already
encapsulates each surface's parsed type `P` and its knowledge of how to translate to the
Anthropic canonical shape:

- Add an optional hook to the `Surface<P>` interface
  (`src/routes/request-pipeline.ts`, near the other `Surface` members):
  ```ts
  /** Estimate input tokens for this surface's parsed request, or undefined to skip. */
  estimateInputTokens?: (parsed: P) => number | undefined;
  ```
  Returning `undefined` means "no estimate / skip" — a surface that cannot estimate (none
  in practice) opts out cleanly without a boolean flag.

- Each surface implements the hook by routing its parsed request to the Anthropic estimator:

  | Surface (`src/routes/responses.ts`) | Parsed type | Conversion to `AnthropicMessagesRequest` |
  |---|---|---|
  | `anthropic` (line ~400) | `AnthropicMessagesRequest` | none — call `estimateAnthropicInputTokens(parsed)` directly |
  | `openai` / chat-completions (line ~485) | `ChatCompletionRequest` | `estimateAnthropicInputTokens(buildAnthropicRequestFromChatCompletion(parsed))` |
  | `gateway` / responses (line ~327) | `ResponseRequest` | `estimateAnthropicInputTokens(buildAnthropicRequestFromChatCompletion(buildChatCompletionRequest(parsed)))` (the existing Responses→CC→Anthropic composition; `buildChatCompletionRequest` is from `src/translation/request.ts:429`, `buildAnthropicRequestFromChatCompletion` from `src/translation/anthropic/request.ts:770`) |

  These translators already exist and are the established cross-surface conversion path —
  no new translation code. The estimator import moves from `responses.ts` (count_tokens
  handler keeps it) into the surface definitions where the hook is built.

### The gate (single point)

In `src/routes/request-pipeline.ts`, **direct-model branch**, immediately after
`ensureModelRuntimeReady` / `ensureModelActive` (current ~`:841`, before the
`supportsStreaming` / `supportsTools` capability checks so a budget failure is the first
rejection), insert:

```ts
// §max_input_tokens: reject before any upstream call when the estimated input
// exceeds the model's context window. Approximate (see plan §Trade-offs);
// absent field → no gate (behavior-preserving).
const budget = selectedModel.maxInputTokens;
if (budget !== null && budget > 0) {
  const estimate = surface.estimateInputTokens?.(parsedRequest);
  if (estimate !== undefined && estimate > budget) {
    throw new RouteError(
      400,
      `Input length ${estimate} tokens exceeds model \`${selectedModel.name}\` max input tokens (${budget}).`,
      { estimate, max_input_tokens: budget, model: selectedModel.name },
    );
  }
}
```

Placement rationale: after model resolution (needs `selectedModel.maxInputTokens`), before
`ctx.getClient` and the streaming/non-streaming upstream calls (~`:897`+ and `:967`+).
A `throw` here is caught by the branch's existing `try/catch` → `sendRouteError(reply, error,
log, surface.format, request.id)` (`src/routes/request-pipeline.ts:1020`), so the error is
formatted per-surface automatically — Anthropic clients get an Anthropic-shaped error,
OpenAI clients an OpenAI-shaped one, gateway/Responses clients the gateway shape. **No new
error-sending code.**

### Error shape

Reuse the existing `RouteError` + `sendRouteError` pattern:
- `new RouteError(statusCode, message, details?)` — `details` spreads into the gateway body
  top level (`src/routes/error-senders.ts:47`).
- `sendRouteError` classifies a `RouteError` as the `"route"` category and dispatches to the
  format builder selected by `surface.format` (`"gateway" | "anthropic" | "openai"`). The
  400 status and per-surface body shape are produced by the existing builders — the gate adds
  no format logic.

`details` carries `{ estimate, max_input_tokens, model }` for operator debugging; it appears
in the gateway/Responses body and is ignored (not echoed) by the Anthropic/OpenAI builders,
matching how every other `RouteError(400, ..., details)` in the pipeline behaves
(e.g. `:581`, `:849`).

### `max_input_tokens` absent → no-op

`GatewayModelConfig.maxInputTokens` is `number | null` (`src/config.ts:308`). `null` (the
default for any model without the field) skips the gate entirely. The `budget > 0` guard also
defends against a nonsensical `0`. Models without `max_input_tokens` keep current behavior
exactly.

## Files the Coder will touch

1. **`src/routes/request-pipeline.ts`** (modify) — add the optional `estimateInputTokens?:`
   hook to the `Surface<P>` interface; add the gate in the direct-model branch.
2. **`src/routes/responses.ts`** (modify) — implement `estimateInputTokens` on each of the
   three surface definitions (anthropic, openai/chat-completions, gateway/responses), wiring
   the existing translators to `estimateAnthropicInputTokens`. The count_tokens handler's
   existing direct use of the estimator is unchanged.

No extraction to `src/shared.ts` is needed: the estimator already lives in a shared module
(`src/translation/anthropic/request.ts`) imported by both `responses.ts` surfaces and (after
this change) referenced only through the surface hooks, not re-imported by the pipeline. The
pipeline stays free of any Anthropic-shape knowledge.

## Test additions

Reference the existing tiers:

- **`tests/anthropic-request-translation.test.ts`** (unit) — add a focused case asserting
  `estimateAnthropicInputTokens` is monotonic in input length and returns a finite positive
  integer for a representative message set (guards the estimator itself, which all three
  surface hooks depend on). This is the "unit test for the estimator" deliverable.
- **`tests/request-pipeline.test.ts`** (pipeline seam) — add, through the test `Surface`
  strategy the harness already builds:
  1. **400 path with budget exceeded** — a surface whose `estimateInputTokens` returns a value
     above `selectedModel.maxInputTokens`; assert the pipeline rejects with status 400 and the
     message mentions the model and the budget, and that **no upstream `getClient` call is
     made** (mock the transport, assert it is never invoked). Use a second surface variant to
     prove the 400 body is surface-formatted (the existing harness already drives multiple
     surfaces).
  2. **No enforcement when `maxInputTokens` is `null`** — same input, model with
     `maxInputTokens: null`; assert the request proceeds to the upstream client and returns
     200 (the dominant existing-fixture case already has `maxInputTokens: null`).
  3. **No enforcement when estimate is under the budget** — `maxInputTokens` set to a value
     above the estimate; assert 200 and the upstream call happens once.
  4. **No `estimateInputTokens` hook** (opt-out) — a surface without the hook; assert no
     enforcement even with a budget set (defensive: the `?.` + `undefined` check).

  These cover the spec scenario for each surface in one tier via the surface-parametrized
  harness.

- **Per-surface wiring** — optionally, a light assertion in `tests/anthropic-translation.test.ts`
  / `tests/responses-client.test.ts` that the surface hooks exist and return finite numbers
  for sample parsed requests; the pipeline test above is the load-bearing coverage, so this is
  lower priority (the Coder may skip if the pipeline tier fully covers).

## Spec scenario coverage

> *"A request whose estimated input exceeds the model's `max_input_tokens` is rejected with
> 400 before any upstream call; a request under the limit, or to a model without
> `max_input_tokens`, is unaffected."*

| Scenario | Covered by |
|---|---|
| Exceeds budget → 400, no upstream call | pipeline test #1 (parametrized across surfaces) |
| Under budget → unaffected (200, upstream called) | pipeline test #3 |
| Model without `max_input_tokens` → unaffected | pipeline test #2 (`maxInputTokens: null`) |
| Applies across all three surfaces | single pipeline gate + surface-parametrized tests (#1 run for gateway/anthropic/openai) |

**4/4 scenarios covered.**

## Trade-offs

- **The estimator is approximate.** `countStringTokens` is a char/whitespace heuristic, not a
  real tokenizer; image blocks use a conservative base64-length proxy. The estimate will
  diverge from the provider's true token count. This is an **accepted** trade-off: the gate's
  purpose is to catch gross overruns (a 200K-token request against a 128K window) cheaply and
  uniformly before a wasted upstream round-trip, not to be byte-exact. A small false-positive
  margin is acceptable and preferable to the status quo (silent truncation or a confusing
  upstream error).
- **Rejected alternative — real tokenizer dependency (tiktoken / provider tokenizers).**
  Rejected because (a) it adds a native/WASM dependency and per-model tokenizer selection
  (different providers tokenize differently), (b) the existing `/v1/messages/count_tokens`
  contract already commits to this same approximate estimator, so the gateway would have two
  inconsistent counts, and (c) the audit explicitly scoped this as a lightweight guardrail, not
  a tokenization overhaul. Exact tokenization can be revisited as a separate improvement if a
  tighter margin is later required.

## Implementation steps (for the Coder)

| step | description | files | execution_type | depends_on |
|---|---|---|---|---|
| 1 | Add optional `estimateInputTokens?: (parsed: P) => number \| undefined` hook to the `Surface<P>` interface in `src/routes/request-pipeline.ts`. | `src/routes/request-pipeline.ts` | modify | — |
| 2 | Add the budget gate in the direct-model branch: after `ensureModelActive`, before the `supportsStreaming` check; `throw new RouteError(400, msg, { estimate, max_input_tokens, model })` when `estimate > budget`; no-op when `maxInputTokens` is null/0 or the hook is absent. | `src/routes/request-pipeline.ts` | modify | 1 |
| 3 | Implement `estimateInputTokens` on each of the three surface definitions in `src/routes/responses.ts`: anthropic → `estimateAnthropicInputTokens(parsed)`; chat-completions → `estimateAnthropicInputTokens(buildAnthropicRequestFromChatCompletion(parsed))`; responses → `estimateAnthropicInputTokens(buildAnthropicRequestFromChatCompletion(buildChatCompletionRequest(parsed)))`. Import the translators/estimator as needed (several already imported). Leave the count_tokens handler's direct estimator use unchanged. | `src/routes/responses.ts` | modify | 1 |
| 4 | Add estimator unit case in `tests/anthropic-request-translation.test.ts` (monotonic, finite, positive). | `tests/anthropic-request-translation.test.ts` | modify | 3 |
| 5 | Add pipeline gate tests in `tests/request-pipeline.test.ts`: 400-on-exceed (no upstream call), under-budget unaffected, null-budget unaffected, no-hook opt-out — parametrized across surfaces. | `tests/request-pipeline.test.ts` | modify | 2, 3 |
| 6 | Run `pnpm lint` / `pnpm typecheck` / `pnpm test`; fix all errors. Commit on `feat/input-token-budget-enforcement`. No remote push. | — | — | 4, 5 |

## Verification (local, by the Coder/Verifier per the project CLAUDE.md)

Start on a non-default port and exercise all three surfaces with both prompts (`Hi` and
`List all files in the current directory`) against a model whose `max_input_tokens` is set
high enough that normal prompts pass (proving no regression), then a second model with a tiny
`max_input_tokens` to observe the 400:

```
PORT=3001 pnpm dev
```

- `POST /v1/responses`, `POST /v1/messages`, `POST /v1/chat/completions` — both prompts return
  200 on the high-budget model.
- Repeat against the tiny-budget model with an oversized prompt → 400 on all three, no
  upstream call.
- Stop the `PORT=3001` instance after testing.

## Notes

- **No remote push.** Commit to `feat/input-token-budget-enforcement`; integration is the
  coordinator's call.
- **No OpenSpec spec delta** (SDD skipped for this additive guardrail).
- All file references are repo-relative.
