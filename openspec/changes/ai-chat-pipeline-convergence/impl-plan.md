# Implementation Plan — ai-chat-pipeline-convergence

> Stage 2 (Planner) artifact. Behavior-preserving partial migration (v1) of
> `src/routes/ai-chat.ts` onto the four shared request-pipeline primitives.
> Grounded in Stage 1 (`proposal.md`, `design.md` Decisions 1–6, `tasks.md`)
> and verified against the live tree at branch
> `feature/ai-chat-pipeline-convergence` HEAD `64eed28` (cut from `develop`
> `c0f7d83b`). Stage 3 (Coder) implements; Stage 4 (Verifier) verifies against
> the acceptance gate.

## Convergence boundary (recap — Decision 1)

**Moves onto shared primitives:** error sending, rate limiting, retry + breaker,
model-resolution lookup. **Stays in ai-chat:** session persistence, audit
events, buffered SSE drain + re-emit, multimodal attachment handling, the
session-precedence ordering inside `resolveModel`, the `AiChatRouteError` class
(retained as the typed thrown error the format builder maps). **Non-goals:**
running ai-chat through `request-pipeline.ts`; pipeline hooks for
session/audit/buffered-stream (v2); unifying ai-chat's per-user limiter with the
gateway per-token limiter; changing the ai-chat JSON error body shape; touching
`responses.ts` or the three inference-surface handlers; circuit-breaker state
persistence.

## Sequencing principle

Each step is independently testable and **behavior-preserving**: after every
step the ai-chat test suite must pass unchanged. The order is load-bearing —
Stage A (error sender) is a prerequisite for Stage C's retry-budget derivation
(the terminal-error envelope and the `retryCount` derivation both flow through
the unified sender). Stages A→B→D are loosely coupled and could be reordered,
but A-first is safest because B's 429 routing, C's upstream-error mapping, and
D's `AiChatRouteError` throws all depend on the unified `"ai-chat"` format.

## Files in scope

- `src/errors.ts` — re-home `AiChatRouteError` (Step 1).
- `src/routes/error-senders.ts` — `"ai-chat"` format + `classifyError` branch (Step 2).
- `src/routes/ai-chat.ts` — adopt unified sender (Step 3), shared limiter (Step 4), model-resolution delegation (Step 5), retry retirement + `retryCount` derivation (Steps 6–7).
- `tests/error-senders.test.ts` (new or existing) — `"ai-chat"` builder coverage (Step 8).
- `tests/ai-chat-rate-limit.test.ts` (new) OR `tests/ai-chat-routes.test.ts` — bounded-eviction coverage (Step 4).

**Out of scope / MUST stay untouched:** `src/routes/responses.ts`, the three
inference-surface handlers, `src/routes/request-pipeline.ts`.

## Acceptance gate (normative, after every step)

All of the following MUST pass unchanged:

```
pnpm test -- ai-chat-routes ai-chat-lifecycle web-ai-chat-stream \
  web-ai-chat-model-resolution web-ai-chat-multimodal \
  web-ai-chat-history web-ai-chat-multimodal-composer
```

Load-bearing assertions that MUST remain green (these are the
behavior-preservation contract):

- `fetchMock` called **3×** for a single transient-failing user message (repeated 503 / network failure / timeout).
- Terminal `retryCount: 2`, `errorClass: "UPSTREAM_UNAVAILABLE"`, `retryable: true`.
- `baseConfig()` sets `maxRetries: 0` (unchanged — the surface-owned `AI_CHAT_MAX_RETRIES = 2` per-call override preserves the budget; do NOT thread `ctx.config.maxRetries`).
- 429 body is the legacy `RATE_LIMITED` shape with `retryAfterSeconds` inside `error`; `rate_limited` audit event recorded.
- Error bodies (401/403/400/422/408/503) are byte-identical to the legacy envelope.

Plus `git diff develop -- src/routes/responses.ts` MUST be empty (Step 9).

---

## Implementation steps

### Step 1 — Re-home `AiChatRouteError` to `src/errors.ts` as a `GatewayError` subclass

**execution_type:** modify · **depends_on:** null · **parallelizable:** false

Move the `AiChatRouteError` class definition from `src/routes/ai-chat.ts:155`
into `src/errors.ts`, re-parenting it to `GatewayError`. Preserve its exact
constructor signature `(statusCode, code, message, options?)` and its existing
fields (`statusCode`, `code`, `retryable`, `retryCount`, `errorClass`) verbatim
— including the `boolean | { retryable?, retryCount?, errorClass? }` options
overload and the `errorClass ?? code` / `retryCount ?? 0` / `retryable ?? false`
defaults — so every `new AiChatRouteError(...)` call site compiles unchanged.

**Add a `retryAfterSeconds?: number` field** (Decision 2 / Q3) so the 429
rate-limit response can carry it through the unified sender. Default it to
`undefined`; populate it only when the options object supplies it. The field is
additive and optional.

In `src/routes/ai-chat.ts`, replace the local class definition with an import
from `../errors.js`. Re-parenting is for hierarchy/place-in-tree consistency
(future `instanceof GatewayError` does not miss it) and to break the
`error-senders.ts → ai-chat.ts` import cycle — it does **not**, by itself, cause
`classifyError` to recognize the error (that is Step 2's dedicated branch).
`instanceof GatewayError` intentionally does NOT match `UpstreamHttpError` /
`UpstreamTimeoutError`, so upstream errors thrown by the client are still
classified as `upstream` — correct and unaffected.

**Files:** `src/errors.ts`, `src/routes/ai-chat.ts`

**Risk note:** behavior-preserving — the constructor signature is unchanged so
all call sites compile. The `retryAfterSeconds` field is optional and absent on
all non-429 paths.

---

### Step 2 — Add the `"ai-chat"` format builder + `classifyError` branch in `error-senders.ts`

**execution_type:** modify · **depends_on:** ["1"] · **parallelizable:** false

This step makes the unified `sendRouteError` able to emit the ai-chat legacy
body. It is additive — no existing format builder changes.

1. **`ErrorFormat` union** (`error-senders.ts:28`): add `"ai-chat"` →
   `"gateway" | "anthropic" | "openai" | "ai-chat"`.

2. **`ErrorCategory` interface** (`error-senders.ts:35`): add the ai-chat-specific
   fields the builder needs to emit — `code`, `message`, `retryable`,
   `retryCount`, `errorClass`, and `retryAfterSeconds?: number`. (Where these
   overlap with existing fields, reuse them; add only what is missing.)

3. **`classifyError`** (`error-senders.ts:69`): add a dedicated
   `instanceof AiChatRouteError` branch **BEFORE** the `RouteError` branch
   (`error-senders.ts:128`). Produce an `ai-chat-route` category that carries
   the error's `statusCode`, `code`, `message`, `retryable`, `retryCount`,
   `errorClass`, and `retryAfterSeconds` (when present). This branch is the
   mechanism that makes the builder receive the right category — **without it a
   re-parented `AiChatRouteError` falls through to the unknown-500 fallback**
   (Decision 2 / Q2). Place it before `RouteError` because
   `classifyError` dispatches on explicit `instanceof` targets and never matches
   `GatewayError` directly.

4. **`formatAiChatError(info: ErrorCategory)`** builder: emit the exact legacy
   body `{ error: { code, message, retryable, requestId, retryCount, errorClass } }`.
   Include `retryAfterSeconds` **ONLY when the category carries it** (the 429
   case) — so non-429 bodies stay byte-identical with no extra key. Reproduce
   the `parseUpstreamError` status→code→`retryable`→message-source mapping
   **verbatim** from the load-bearing table (Decision 4 / Q4 — see Step 7's
   `parseUpstreamError` table). Consume `parseUpstreamError` (kept in Step 7) as
   the single source of truth for the status→code/message mapping so the builder
   does not "rationalize" an ad-hoc mapping. Map the circuit-open category
   (`UPSTREAM_CIRCUIT_OPEN`, HTTP 503, carries `retryAfter`) into the legacy
   envelope as upstream-unavailable 503, preserving the frontend's existing
   upstream-unavailable handling.

5. **`sendRouteError` builder selection** (`error-senders.ts:333`): wire
   `"ai-chat"` → `formatAiChatError`. The unified sender resets
   `content-type` to `application/json; charset=utf-8` before sending
   (`error-senders.ts:321`) — strictly safer than ai-chat's private sender.

**Files:** `src/routes/error-senders.ts`

**Risk note:** additive — no existing format builder changes. The
`ai-chat-route` category is only produced by the new `instanceof` branch.

---

### Step 3 — Adopt the unified `sendRouteError` in `ai-chat.ts`; delete the private sender

**execution_type:** modify · **depends_on:** ["2"] · **parallelizable:** false

1. Replace every call to ai-chat's private `sendRouteError(reply, error, requestId)`
   (`ai-chat.ts:844`) with the unified
   `sendRouteError(reply, error, request.log, "ai-chat", requestId)`. Pass the
   fastify `request.log` as the log argument (the unified signature is
   `(reply, error, log, format, requestId)`).

2. The 429 rate-limit branch (`ai-chat.ts:939–949`) currently inline-sends the
   429 body. Replace the inline send with a throw:
   `throw new AiChatRouteError(429, "RATE_LIMITED", localizedMessage("RATE_LIMITED"),
   { retryable: true, retryCount: 0, errorClass: "RATE_LIMITED", retryAfterSeconds })`
   — and let it route through the unified sender. **No divergent inline 429
   send.** The `"ai-chat"` builder includes `retryAfterSeconds` only when
   present, so the 429 body is byte-identical; non-429 bodies gain no extra key.

3. Delete the private `sendRouteError` (`ai-chat.ts:844`) and `toErrorPayload`
   (`ai-chat.ts:797`). Fold `toErrorPayload`'s field mapping into the
   `formatAiChatError` builder (Step 2) — it is the same mapping.

4. The stream-error path (`ai-chat.ts:1333`) emits an SSE `error` event, not a
   JSON body. Keep that path emitting the SSE `error` event payload
   byte-identically (it is consumed by the frontend's stream parser). The
   unified sender is for the JSON HTTP-error path only; the SSE terminal
   `error` event is unchanged.

**Files:** `src/routes/ai-chat.ts`

**Risk note:** the unified sender resets content-type before sending — strictly
safer. The SSE `error` event path is untouched.

**Verify after this step:** full ai-chat suite (acceptance gate above).

---

### Step 4 — Migrate the rate limiter to shared `createIpRateLimiter` (bounded eviction)

**execution_type:** modify · **depends_on:** ["3"] · **parallelizable:** false

1. Instantiate a `createIpRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS,
   maxRequests: RATE_LIMIT_MAX_REQUESTS, maxEntries: options.config.rateLimitMapMaxEntries })`
   scoped to the `aiChatRoutes` plugin closure (a distinct instance from the
   gateway per-token limiter — different key, different budget, different auth
   model; the two share the implementation, not the instance).

2. Replace the `enforceRateLimit(userId)` call site (`ai-chat.ts:928`) with
   `limiter.check(extractUserId(request), Date.now())` (keyed on `x-user-id`,
   the session identity — NOT the auth-token hash). `check()` returns
   `{ limited, retryAfterSeconds }`; ai-chat keeps the `rate_limited` audit event
   and the response body (now routed through the unified sender per Step 3).

3. Delete `userRateWindows` (`ai-chat.ts:84`) and `enforceRateLimit`
   (`ai-chat.ts:280`). The `RATE_LIMIT_MAX_REQUESTS` (30) and
   `RATE_LIMIT_WINDOW_MS` (60s) constants are preserved. The `check()`
   semantics match `enforceRateLimit` exactly (same window filter, same
   `Retry-After` derivation); the `maxEntries` eviction is additive (only
   triggers on overflow).

4. **Test (Step 4b):** add a test asserting the ai-chat limiter evicts under
   `x-user-id` churn: drive > `maxEntries` distinct users and assert the shared
   limiter's exposed `windows` Map size does not exceed `maxEntries`. Verify the
   429 body (`RATE_LIMITED` + `retryAfterSeconds`) and the `rate_limited` audit
   event are unchanged. Place in a new `tests/ai-chat-rate-limit.test.ts` or
   extend `tests/ai-chat-routes.test.ts`.

**Files:** `src/routes/ai-chat.ts`, `tests/ai-chat-routes.test.ts` (or new `tests/ai-chat-rate-limit.test.ts`)

**Risk note:** the hot path is O(1) and unchanged for in-bounds traffic. The
eviction only triggers on overflow — a strict memory-bound improvement (the last
unbounded limiter in the gateway), with no behavior change for in-bounds traffic.

**Verify after this step:** `ai-chat-routes` + `ai-chat-lifecycle` + the new
rate-limit test.

---

### Step 5 — Delegate model-resolution lookup to shared `findConfiguredModel`

**execution_type:** modify · **depends_on:** ["3"] · **parallelizable:** false

1. Replace the inline `findActive` closure (`ai-chat.ts:484–485`) with
   `findConfiguredModel(config, name)` imported from
   `src/routes/model-resolution.ts`. `filterActiveModels` (`ai-chat.ts:472`) is
   already shared — unchanged. `ensureModelRuntimeReady` (`ai-chat.ts:850–857`)
   already delegates via `errorFactory` — unchanged.

2. **Preserve the active-set semantics (load-bearing — Decision 5 / tasks D1):**
   the inline closure searches `activeModels` (the filtered set), while
   `findConfiguredModel` searches `config.models` (unfiltered). A matched but
   **inactive** model MUST be rejected as unroutable → throw
   `AiChatRouteError(400, "VALIDATION_ERROR", ...)` — do NOT route to an
   inactive model. Either (a) filter the `findConfiguredModel` result to active
   AFTER the lookup (reject an inactive matched model as unroutable), or (b) keep
   the lookup on `activeModels`. Verify with the existing
   `tests/web-ai-chat-model-resolution.test.ts`.

3. Keep unchanged: the session-precedence wrapper (`sessionModel ?? clientModel
   ?? config.defaultModel`), the `{ model, stampedModel }` return shape, the
   `AiChatRouteError` throws (503 on no configured/active model, 400 on an
   unroutable requested model), the default→first-active fallback
   (`ai-chat.ts:500–503`), and the mid-session model-switch logic.

**Files:** `src/routes/ai-chat.ts`

**Risk note:** `findConfiguredModel` does `config.models.find(m => m.name === name)`,
identical to the inline `activeModels.find(...)`. The one regression risk is the
active-vs-inactive asymmetry above — pin it and verify against
`web-ai-chat-model-resolution.test.ts`.

**Verify after this step:** `web-ai-chat-model-resolution` + `ai-chat-routes`.

---

### Step 6 — Rename `MAX_TRANSIENT_RETRIES` → `AI_CHAT_MAX_RETRIES`; thread it per-call

**execution_type:** modify · **depends_on:** ["3"] · **parallelizable:** false

1. Rename the constant `MAX_TRANSIENT_RETRIES` (`ai-chat.ts:42`, value `2`) to
   `AI_CHAT_MAX_RETRIES` (value unchanged). This is the ai-chat surface's owned
   retry budget, independent of `ctx.config.maxRetries` — preserving today's
   behavior where the hand-rolled loop ignored the gateway `max_retries` knob
   (Decision 4a — the minimal-diff, behavior-preserving choice).

2. This step prepares the per-call `PerRequestOptions.maxRetries: AI_CHAT_MAX_RETRIES`
   threading that Step 7 wires into the direct client calls. Do NOT thread
   `ctx.config.maxRetries` — the existing tests' `baseConfig()` sets
   `maxRetries: 0`; threading `ctx.config.maxRetries` would produce 1 attempt and
   regress the `toHaveBeenCalledTimes(3)` / `retryCount: 2` gate.

**Files:** `src/routes/ai-chat.ts`

**Risk note:** pure rename — compiles to identical behavior until Step 7 rewires
the call sites. The client constructor's `maxRetries: 0` (`ai-chat.ts:883`) is
left in place; the per-call override takes precedence via
`resolveRequestOptions` (`options?.maxRetries ?? instanceMaxRetries`).

---

### Step 7 — Retire `callChatCompletionsWithRetry`; direct client calls + `retryCount` derivation

**execution_type:** modify · **depends_on:** ["6"] · **parallelizable:** false

This is the central behavior-preservation step (Decision 4). It depends on Step 6
(the renamed budget constant) and Step 3 (the unified sender for the terminal
error envelope).

1. **Replace the two outer call sites** (`ai-chat.ts:1065` non-stream,
   `ai-chat.ts:1218` stream) — currently
   `upstream = await callChatCompletionsWithRetry(request, {...})` — with direct
   client calls:
   - non-stream: `upstream = await client.createCompletion(upstreamRequest, undefined, { timeoutMs, maxRetries: AI_CHAT_MAX_RETRIES })`
   - stream: `upstream = await client.createCompletionStream(upstreamRequest, undefined, { timeoutMs, maxRetries: AI_CHAT_MAX_RETRIES, signal })`
   (the `disconnectController.signal` is forwarded on both paths — unchanged).

   Note: `callChatCompletionsWithRetry` already calls `createCompletion` /
   `createCompletionStream` internally (`ai-chat.ts:652,666`); retiring it means
   inlining those direct calls at the two outer sites, removing the wrapper's
   loop/classifier scaffolding.

2. **Derive `retryCount` from a surface-owned observation wrapper (SOLE
   mechanism — Decision 4 / Q5).** `retryCount` is NOT observable on the thrown
   error anywhere in the SDK/transport stack (the OpenAI `APIError` has no
   retry-count field; `createUpstreamErrorMapper` drops it; `UpstreamHttpError`
   carries only `statusCode`/`statusText`/`body`; `withCircuitBreaker` does not
   annotate it). So wrap the direct call in a `try/catch` that counts attempts:
   one increment per caught-and-rethrown transient, capping at
   `AI_CHAT_MAX_RETRIES`. The deterministic contract:
   - `retryCount = AI_CHAT_MAX_RETRIES` (= 2) on terminal transient failure (3 attempts).
   - `retryCount = 0` on non-retried failure (4xx-other-than-429, 504 timeout
     pass-through, circuit-open).
   Drop the "derive from `UpstreamHttpError`'s retry info" framing — that info
   is never available (a dead branch).

3. Map the thrown `UpstreamHttpError` / `UpstreamCircuitOpenError` into the
   legacy ai-chat error envelope via the unified sender (Step 3). The circuit
   breaker (already in the client) becomes the primary short-circuit boundary.

4. **Delete** `callChatCompletionsWithRetry` (`ai-chat.ts:621–760`) and its
   private classifiers `isTransientUpstreamStatus` (`ai-chat.ts:301`) and
   `classifyNetworkFailure` (`ai-chat.ts:354`).

5. **KEEP `parseUpstreamError`** (`ai-chat.ts:314`) as the source-of-truth
   status→code mapping consumed by the `"ai-chat"` format builder / the
   `classifyError` ai-chat branch (Step 2). Do NOT delete it; do NOT fold an
   ad-hoc mapping into the builder. Reproduce its mapping **verbatim** — the
   load-bearing table (Decision 4 / Q4):

   | Upstream status | `code` | `retryable` | Message source |
   |---|---|---|---|
   | 401 | `UNAUTHORIZED` | `false` | localized (early-return — NO payload extraction) |
   | 403 | `FORBIDDEN` | `false` | localized (early-return — NO payload extraction) |
   | 429 | `RATE_LIMITED` | `true` | localized (early-return — NO payload extraction) |
   | 400, 422 | `VALIDATION_ERROR` | `false` | upstream `body.error.message` / `body.error` string if present, else localized |
   | 408 | `UPSTREAM_TIMEOUT` | `true` | upstream `body.error.message` / `body.error` string if present, else localized |
   | 500/502/503/504 (and other transient) | `UPSTREAM_UNAVAILABLE` | `true` | upstream `body.error.message` / `body.error` string if present, else localized |
   | other (404/405/409/451/...) | `UPSTREAM_UNAVAILABLE` | `false` | upstream `body.error.message` / `body.error` string if present, else localized |

   Key asymmetries the builder MUST preserve: 401/403/429 early-return and
   NEVER honor the upstream `body.error.message` (always localized); 400/422/
   408/default DO honor the upstream JSON message (`body.error.message` string,
   or `body.error` string, else localized; non-JSON → localized). `errorClass`
   always equals `code` on every path.

6. **Timeout pass-through preserved:** an initial-fetch
   `UpstreamTimeoutError(504)` raised inside the client surfaces to the handler
   as an `UpstreamHttpError`, mapped by the `"ai-chat"` builder to the legacy
   envelope at HTTP 504 — no retry (the SDK does not retry a gateway-watchdog
   504; it retries only on transient HTTP status codes and connection errors it
   observes from the upstream).

7. The 406 streaming-fallback branch does NOT apply to ai-chat (ai-chat always
   uses `chat-completions` natively and does not send the Anthropic streaming
   `Accept` header) — confirmed in Stage 1; no change needed.

**Files:** `src/routes/ai-chat.ts`, `src/routes/error-senders.ts` (builder consumes `parseUpstreamError` mapping per Step 2)

**Risk note:** the existing tests assert `retryCount: 2` and `fetchMock` 3× for
repeated 503 / network failure / timeout — these are the acceptance gate. The
SDK's backoff+jitter may change attempt timing (not the count); the tests assert
count, not timing, so they still pass. The one silent-regression risk is the
`parseUpstreamError` mapping — pin the table and reproduce it from the single
source of truth (do NOT rationalize).

**Verify after this step:** full ai-chat suite — especially the retry-count
tests (`fetchMock` 3×, `retryCount: 2`) and the rate-limit test
(`retryAfterSeconds`, `RATE_LIMITED` body).

---

### Step 8 — Add focused tests for the `"ai-chat"` format builder + circuit-open mapping

**execution_type:** modify · **depends_on:** ["2"] · **parallelizable:** false

Add a focused test (in `tests/error-senders.test.ts` or a new file) asserting the
`"ai-chat"` format builder produces the exact legacy body for each
`AiChatRouteError` category: `UNAUTHORIZED`, `FORBIDDEN`, `RATE_LIMITED` (with
`retryAfterSeconds`), `VALIDATION_ERROR`, `UPSTREAM_TIMEOUT`,
`UPSTREAM_UNAVAILABLE` — and the circuit-open 503 mapping (circuit-open →
upstream-unavailable 503 in the legacy envelope). This is the
behavior-preservation contract for the error-sender adoption (Stages A2/E2 in
`tasks.md`).

**Files:** `tests/error-senders.test.ts` (or new `tests/ai-chat-error-format.test.ts`)

**Verify after this step:** the new test + `ai-chat-routes`.

---

### Step 9 — Verify non-goals (acceptance gate, no code change)

**execution_type:** modify (verification only) · **depends_on:** ["3","4","5","7","8"] · **parallelizable:** false

Run the full acceptance gate (the test command above) and confirm:

1. All named ai-chat test files pass unchanged.
2. `git diff develop -- src/routes/responses.ts` is empty — the three
   inference-surface handlers are untouched.
3. `pnpm openspec validate ai-chat-pipeline-convergence` passes (the spec
   deltas are Stage 1 artifacts; the impl plan does not modify them, but
   validate should still pass against the change folder).

This step writes no production code — it is the acceptance gate the Coder runs
after Steps 1–8. Listed as a step so the Coder/Verifier has an explicit
verification entry point.

**Files:** _(no source files — verification gate)_

---

## Key tradeoffs

- **(a) per-call surface-owned `AI_CHAT_MAX_RETRIES` vs (b) `ctx.config.maxRetries` (Decision 4).** Chose (a): preserves the 3-attempt / `retryCount: 2` observable budget without touching `baseConfig()` or the gateway `max_retries` default. Tradeoff: ai-chat's retry budget is NOT the gateway `max_retries` knob — but that is already true today (the hand-rolled loop ignored it), so (a) preserves the status quo rather than introducing divergence.
- **New `"ai-chat"` format builder vs mapping to an existing builder (Decision 2).** A dedicated builder is the minimal, behavior-preserving path — the existing builders produce materially different body shapes that would break the frontend's field-by-field parsing (`code`, `retryable`, `retryCount`, `errorClass`).
- **Re-parent `AiChatRouteError` to `GatewayError` + dedicated `instanceof` branch (Decision 2).** Re-parenting alone does NOT cause recognition (`classifyError` never matches `GatewayError` directly); the dedicated branch is the mechanism. Tradeoff: two coordinated edits (errors.ts + error-senders.ts) instead of one — but both are additive and the branch placement is unambiguous (before `RouteError`).
- **Partial migration v1, not full pipeline adoption (Decision 1/6).** Keeps the change tractable and behavior-preserving. Tradeoff: session/audit/buffered-stream stay duplicated in ai-chat — explicitly deferred to v2 (a separate, larger design with pipeline hooks).
- **`maxEntries` eviction on the ai-chat limiter (Decision 3).** A strict memory-bound improvement (the last unbounded limiter). Tradeoff: a new eviction path, but it only triggers on overflow — no behavior change for in-bounds traffic.

## Open questions

None. All Stage 1 grill questions (Q1–Q5) are adjudicated in `design.md`
Decisions 2–4, and the retry-budget surface (`AI_CHAT_MAX_RETRIES = 2`, NOT
`ctx.config.maxRetries`) is normative in the `upstream-resilience` spec delta.

## Handoff notes

- **Branch:** `feature/ai-chat-pipeline-convergence` (already checked out in the worktree at `~/Codes/Agentic/llm-gateway/.worktree/com548-architect`). Commit to this branch — **no remote push** (a human action per the parent issue COM-546).
- **Base:** `develop @ c0f7d83b`; Stage 1 artifacts are at branch HEAD `64eed28` (this impl-plan commits on top).
- **Step order is load-bearing:** A (1→2→3) before C (6→7), because Step 7's terminal-error envelope and `retryCount` derivation both flow through the unified sender from Step 3. Steps 4, 5, 8 are loosely coupled to A but safest after Step 3.
- **`parseUpstreamError` is load-bearing (Step 7 / Decision 4-Q4):** reproduce its mapping verbatim from the table; do NOT rationalize. This is the one place a behavior-preserving migration silently regresses.
- **Acceptance gate after every step:** the test command above; the load-bearing assertions (`fetchMock` 3×, `retryCount: 2`, 429 `retryAfterSeconds`, byte-identical error bodies) MUST stay green.
- **Non-goals are explicit and verified in Step 9:** `responses.ts` and the three inference-surface handlers MUST stay untouched; full pipeline adoption is v2.
