## Why

The `unified-error-handling` capability spec already requires behaviors that are **not realized in the code**: it mandates a single `sendRouteError` and a single `requestUsesTools`, yet `src/routes/responses.ts` (2490 lines) still carries the three original senders (`sendError`, `sendAnthropicError`, `sendOpenAiError`) and three `*RequestUsesTools` predicates. The prior archived `deduplicate-error-handling` change declared the capability but only partially landed it (or regressed), and the archived `split-monolithic-responses` change declared an `error-senders.ts` extraction that never happened — `src/routes/error-senders.ts` does not exist. This change closes the spec-vs-implementation drift by MODIFYING the existing capability to pin the remaining mechanisms, then decomposing + consolidating.

A second motivation is the broader error-model fragmentation the feat branch actually carries: **7 incompatible error classes across 4 files** (`RouteError`, `AiChatRouteError`, `ChainExhaustedError`/`ChainBudgetExceededError`/`ChainInactiveError`, `UpstreamHttpError`/`UpstreamTimeoutError`), with `RouteError` private to `responses.ts:155` (not exported). Because `RouteError` is unexported, `src/chain-executor.ts:572` defines `isRouteError()` — structural duck-typing with an explicit comment, *"RouteError is defined locally in responses.ts and not exported, so we detect it structurally"* — instead of `instanceof`. `resolveModel` and `ensureModelRuntimeReady` are duplicated under the same names in both `src/routes/responses.ts` (749, 800) and `src/routes/ai-chat.ts` (455, 845) with divergent error types and semantics.

## What Changes

- **MODIFY `unified-error-handling`** (the capability already exists live): tighten "Error sender SHALL be a single parameterized function" with the format-strategies design, and ADD requirements for a shared exported `GatewayError` base class (replacing the unexported `RouteError` + the `isRouteError()` duck-typing hack) so `chain-executor.ts` uses `instanceof`. The three API response error-body shapes are preserved exactly ("Existing error-handling behavior SHALL be preserved").
- **MODIFY `shared-utilities`**: add requirements for a shared `resolveModel` + `ensureModelRuntimeReady` contract used by BOTH `responses.ts` and `ai-chat.ts` (eliminating the duplicate implementations, accounting for their divergent semantics), and a shared `setSseHeaders(reply)` helper for the 10 duplicated `text/event-stream; charset=utf-8` calls.
- **A single parameterized `sendRouteError(reply, error, log, format, requestId?)`** with the three response shapes (Responses, Anthropic, OpenAI) as format strategies on one sender, replacing `sendError`/`sendAnthropicError`/`sendOpenAiError`.
- **A single `requestUsesTools` predicate** replacing the three `*RequestUsesTools` functions.

All changes are behavior-preserving: the three API error-body shapes, all status codes, retryability semantics in `chain-executor.ts`, and all SSE event sequences remain identical. This is a refactor, not a behavior change — no client observes a different response.

## Capabilities

### Modified Capabilities

- `unified-error-handling`: Tighten the single-sender requirement to a format-strategy design; add a shared exported `GatewayError` base class requirement that retires the `isRouteError()` structural-detection hack; preserve the unified tools predicate and behavior-preservation requirements.
- `shared-utilities`: Add a shared `resolveModelCore` + thin per-surface `resolveModel` wrappers (consolidating the `responses.ts` + `ai-chat.ts` duplicates while preserving each surface's divergent status codes — 404 vs 503/400 — via a neutral no-match core result), a shared `ensureModelRuntimeReady`, and a `setSseHeaders` SSE-header helper.

## Impact

- **Code**: `src/routes/responses.ts` (2490 lines) — remove `sendError`/`sendAnthropicError`/`sendOpenAiError` (1093, 1176, 1272), remove the three `*RequestUsesTools` predicates (1371, 1383, 1399), replace inline `resolveModel` (749) / `ensureModelRuntimeReady` (800) with shared imports, replace 10 inline `reply.type("text/event-stream; charset=utf-8")` calls with `setSseHeaders(reply)`. `src/routes/ai-chat.ts` — replace `AiChatRouteError` (150), `resolveModel` (455), `ensureModelRuntimeReady` (845) with shared-module equivalents/imports. `src/chain-executor.ts` — replace `isRouteError()` (572) with `instanceof GatewayError`/`RouteError`; remove the structural-detection function. New shared module(s) for `GatewayError` + `sendRouteError` + format builders + `requestUsesTools` + `resolveModel`/`ensureModelRuntimeReady` + `setSseHeaders`. `src/upstream/chat-completions-client.ts` `UpstreamHttpError`/`UpstreamTimeoutError` are referenced, not changed.
- **APIs**: No API changes. Error response bodies, status codes, headers, and retryability remain identical for each of the three formats.
- **Dependencies**: No new dependencies.
- **Config**: No config changes.
- **Tests**: All existing error-handling, chain-executor retry, and route tests pass unchanged (imports updated). New unit tests cover `sendRouteError` across all three formats × error categories, `requestUsesTools`, `resolveModel`/`ensureModelRuntimeReady`, `setSseHeaders`, and `GatewayError` `instanceof` recognition.
