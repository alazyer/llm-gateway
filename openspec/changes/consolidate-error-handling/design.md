## Context

`src/routes/responses.ts` is a 2490-line monolith serving three API surfaces. Its error paths are triplicated: `sendError` (`responses.ts:1093`), `sendAnthropicError` (`responses.ts:1176`), and `sendOpenAiError` (`responses.ts:1272`) each repeat identical control flow across **six** error categories — `UpstreamHttpError`, `ChainInactiveError`, `ChainExhaustedError`, `ChainBudgetExceededError`, `RouteError`, and the unhandled fallback — differing only in the JSON body shape. The live `unified-error-handling` spec already mandates a single `sendRouteError`, but the implementation never landed (the archived `deduplicate-error-handling` change declared it; the archived `split-monolithic-responses` change declared an `error-senders.ts` extraction that also never happened — `src/routes/error-senders.ts` does not exist).

The error model is further fragmented across the codebase: **7 error classes in 4 files** — `RouteError` (private, `responses.ts:155`), `AiChatRouteError` (private, `ai-chat.ts:150`), `ChainExhaustedError`/`ChainBudgetExceededError`/`ChainInactiveError` (exported, `chain-executor.ts:18,34,44`), and `UpstreamHttpError`/`UpstreamTimeoutError` (exported, `chat-completions-client.ts:63,89`). Because `RouteError` is unexported, `src/chain-executor.ts:572` defines `isRouteError()` — structural duck-typing with the verbatim comment, *"RouteError is defined locally in responses.ts and not exported, so we detect it structurally"* — instead of `instanceof`, used at `chain-executor.ts:97` to mark route errors non-retryable. `resolveModel` and `ensureModelRuntimeReady` are duplicated under the same names in `responses.ts` (749, 800) and `ai-chat.ts` (455, 845) with divergent signatures, return types, error classes, and status codes. The SSE-header literal `reply.type("text/event-stream; charset=utf-8")` is repeated 10 times in `responses.ts`.

The three `*RequestUsesTools` predicates (`responses.ts:1371,1383,1399`) duplicate the same logic with superficial type differences; `responseRequestUsesTools` lacks the `typeof tool_choice === "string"` guard the other two have, but converges observably.

## Goals / Non-Goals

**Goals:**
- Realize the live spec's single-sender requirement via one parameterized `sendRouteError` with format strategies, covering all six error categories × three formats.
- Export a shared `GatewayError` base class so `RouteError` is identifiable via `instanceof` from any module; retire `isRouteError()`.
- Consolidate the three tools-detection predicates into one.
- Consolidate `resolveModel`/`ensureModelRuntimeReady` into shared modules used by both route surfaces, preserving each surface's divergent observable behavior.
- Add a `setSseHeaders(reply)` helper for the 10 duplicated SSE-header calls.
- Preserve all client-observable behavior exactly — error bodies, status codes, headers, retryability, SSE sequences.

**Non-Goals:**
- The broader `responses.ts` decomposition (extracting `model-records.ts`, `request-parsers.ts`, `copilot-proxy-adapter.ts`, `stream-helpers.ts`, splitting the route plugin into three). The archived `split-monolithic-responses` change owns that; this change only extracts the error/model/SSE-header concerns.
- Merging `UpstreamHttpError`/`UpstreamTimeoutError` or the three chain-error classes into `GatewayError`. They are semantically distinct and stay separate (each has its own fields and `instanceof` branches in the sender).
- Forcing `responses.ts` `resolveModel` and `ai-chat.ts` `resolveModel` onto one signature. Their semantics diverge (chain support vs session/stamping; 404 vs 503/400); the shared module provides composable helpers, not a single merged signature.
- Changing any error response format, status code, retryability rule, or adding `requestId` to error bodies.
- Backpressure, usage-tracking, rate-limiting/auth (sibling improvements).
- Touching `src/translation/` or `src/copilot-proxy/`.

## Decisions

### 1. `GatewayError` base class shape and export location

**Decision**: Define `class GatewayError extends Error` in a new shared module `src/errors.ts` with fields `statusCode: number`, `code: string`, `message: string` (inherited from `Error`), and `details?: Record<string, unknown>`. `RouteError` becomes `class RouteError extends GatewayError` exported from the same module, preserving the `(statusCode, message, details?)` constructor and `this.name = "RouteError"`. `src/routes/responses.ts` re-exports `RouteError` for backward compatibility.

**Rationale**: `RouteError` is currently private to `responses.ts`, forcing `chain-executor.ts` to duck-type via `isRouteError()`. A shared, exported base lets every module use `instanceof GatewayError`. `src/errors.ts` is chosen over `src/shared.ts` because `shared.ts` holds generic value utilities (`isRecord`, SSE formatters); a dedicated errors module keeps the error hierarchy discoverable. The `code` field is added (absent from `RouteError` today) to give a stable machine-readable identifier; in the initial refactor it is optional/derived, future-proofing for `AiChatRouteError`-style classification without changing behavior.

**Alternative considered**: Keep `RouteError` private and export a separate `isRouteError(error)` predicate. Rejected — preserves the duck-typing hazard this change retires.

**Alternative considered**: Put the class in `src/shared.ts`. Rejected — would widen `shared.ts` into an import hub and blur its responsibility.

### 2. One sender with format strategies vs. three thin wrappers

**Decision**: A single `sendRouteError(reply, error, log, format, requestId?)` that classifies the error once across the six categories (in the current branch order: `UpstreamHttpError` → `ChainInactiveError` → `ChainExhaustedError` → `ChainBudgetExceededError` → `RouteError`/`GatewayError` → fallback) and delegates body construction to three pure format builders: `formatGatewayError`, `formatAnthropicError`, `formatOpenAiError`. The three original functions are deleted.

**Rationale**: The three senders share identical control flow; only the body shape varies. One classifier + three pure builders separates "what happened" from "how to format it," makes each builder independently unit-testable, and removes the manual-sync hazard (a fix in one sender no longer needs copying to the other two).

**Alternative considered**: Keep three senders + a shared `classifyError` helper. Rejected — an intermediate data structure that is just a reshaping, with no reduction in function count.

**Alternative considered**: Strategy-object pattern. Rejected — over-engineered for three stable output formats.

### 3. Preserving the error-body shapes exactly (six categories × three formats)

**Decision**: The format builders are specified scenario-by-scenario (see `unified-error-handling` spec) against the current output captured from `responses.ts:1093-1362`. The classification order and the per-category status codes (503/502/504 for the chain errors, `RouteError.statusCode`, upstream `statusCode`, 500 fallback) are preserved verbatim. The gateway format spreads `error.details` at the top level and includes the chain metadata fields (`chain`, `activeModels`/`totalModels`, `modelsTried`, `attempts`) for chain errors; the Anthropic and OpenAI formats collapse chain errors to the standard `{type:"error", error:{type:"api_error", message}}` / `{error:{message, type:"api_error"}}` envelope. The content-type is reset to `application/json; charset=utf-8` before sending in every path.

**Rationale**: This is the highest-risk part of a pure refactor. Pinning each format × category × status-band as a spec scenario makes regression observable and gives the Coder a checklist. The chain-error collapse for Anthropic/OpenAI is a subtle, easily-broken behavior — the scenarios call it out explicitly.

**Edge case — `details` spread**: The gateway format spreads `error.details` at the top level (`{ error: message, ...details }`) and omits it when absent. Must be replicated exactly (spread, not nested).

### 4. Retire `isRouteError()` in chain-executor.ts

**Decision**: Replace the `isRouteError(error)` call at `chain-executor.ts:97` with `error instanceof GatewayError` (or `error instanceof RouteError`), preserving the "route errors are always non-retryable" semantics. Delete the `isRouteError()` function at `chain-executor.ts:572` and its duck-typing comment.

**Rationale**: With `GatewayError`/`RouteError` exported from `src/errors.ts`, structural detection is unnecessary. `instanceof` is type-safe and self-documenting.

**Trade-off — `AiChatRouteError` is not a `GatewayError`**: `AiChatRouteError` (ai-chat surface) is currently a separate `Error` subclass and does not flow into the chain executor (ai-chat does not use chain execution). If a future change routes ai-chat errors through chain execution, `AiChatRouteError` would need to extend `GatewayError` too, or it would be misclassified as retryable. Out of scope here; noted as a risk. The initial refactor MAY make `AiChatRouteError` extend `GatewayError` if low-cost, but the spec does not require it (it only requires `RouteError` consolidation and `isRouteError` removal).

### 5. Consolidating `resolveModel` / `ensureModelRuntimeReady` — shared core + thin per-surface wrappers

**Decision**: Provide a shared `resolveModelCore` plus shared primitives (`findConfiguredModel`, `findChain`, `filterActiveModels`, `ensureModelRuntimeReady`) in a shared module (e.g., `src/routes/model-resolution.ts` or `src/shared.ts`). The shared core returns a **neutral match/no-match result WITHOUT throwing a surface-specific error** — it locates the configured model / chain descriptor / active model set and returns `undefined` (or a discriminated `not-found` value) on a miss. Each route surface keeps a **thin `resolveModel` wrapper** that calls the shared core and, on a no-match, throws ITS OWN error type and status code: `responses.ts` throws `RouteError` **404**; `ai-chat.ts` throws `AiChatRouteError` **503** (no active model) / **400** (model not available). `ai-chat.ts` keeps its `{model, stampedModel}` return shape and session/client precedence; `responses.ts` keeps its `GatewayModelConfig | ChainDescriptor` return and `chain-` support. Both surfaces import the shared core/primitives and SHALL NOT define duplicated lookup logic.

**Rationale**: This is the load-bearer for "behavior-preserving." A single shared `resolveModel` returning one type cannot throw two different status codes for the same "unknown model" input without either a caller-supplied error factory or caller-side catch-and-rewrap — both of which obscure control flow. The core+wrapper split is the cleanest mechanism: the genuinely shared logic (lookup, active-filter, chain resolution, runtime-ready assertion) lives once in the core; the divergent policy (which error type/status to throw, which return shape to produce) stays in each surface's thin wrapper. `ensureModelRuntimeReady` is genuinely identical in shape (throws 500 when `baseUrl`/`apiKey` missing) and consolidates cleanly into the shared module; only the thrown error class differs, which the shared `GatewayError` base can unify.

**Alternatives considered**:
- (a) A single shared `resolveModel(config, requestedModel?, errorFactory?)` taking a caller-supplied error constructor. Rejected — threads an error factory through the core, coupling it to surface error types, and still cannot express ai-chat's two distinct status codes (503 vs 400) from one factory cleanly.
- Force one `resolveModel(config, requestedModel?)` signature onto both surfaces. Rejected — changes ai-chat's status codes (404 vs 503/400) and breaks session/stamping and chain support — a behavior change.
- (c) Caller-side catch-and-rewrap (each surface catches the core's throw and rewraps). Rejected — using exceptions for normal control flow between the core and wrapper is an anti-pattern here; the core returning a neutral result is clearer and avoids the cost/obscurity of throw-catch for the no-match path.

### 6. `responses.ts` decomposition is a non-goal

**Decision**: This change does NOT decompose `responses.ts` beyond extracting error/model/SSE-header concerns into shared modules. The broader six-module split is owned by the archived `split-monolithic-responses` change and is out of scope here.

**Rationale**: The unified-error-model + model-resolution + SSE-helper slice is the higher-leverage, lower-risk dedup; it lands independently and keeps the diff reviewable.

### 7. Migration order so tests stay green at each step

**Decision**: Order the work so each step compiles and passes tests before the next:
1. Add `src/errors.ts` with `GatewayError` + `RouteError` (subclass, re-exported from `responses.ts`). Replace the local `RouteError` definition with the import. → build + test.
2. In `chain-executor.ts`, replace `isRouteError(error)` with `error instanceof GatewayError`/`RouteError`; delete `isRouteError()`. → build + test.
3. Add `setSseHeaders` to the shared module; replace the 10 inline SSE-header calls in `responses.ts` (and any in `ai-chat.ts`). → build + test.
4. Add the shared model-resolution primitives + `ensureModelRuntimeReady`; re-point `responses.ts` and `ai-chat.ts` to import them, preserving each surface's status codes/return shapes. → build + test.
5. Add `requestUsesTools`; replace the three predicates. → build + test.
6. Add `sendRouteError` + the three format builders; replace `sendError`/`sendAnthropicError`/`sendOpenAiError` call sites; delete the three old functions. → build + test.
7. Add unit tests for all new shared functions (every format × category × status-band, predicate cases, resolution cases, `setSseHeaders`, `GatewayError instanceof`). → test.

**Rationale**: Introducing the shared module and re-pointing imports/classification first means the deletion of duplicated code in later steps is a pure call-site swap, never a simultaneous rewrite. Each step is independently revertible.

## Risks / Trade-offs

- **Six-category × three-format matrix is large** → 18 distinct body shapes must be preserved. Mitigated by per-scenario spec scenarios and a unit test per cell.
- **Chain-error collapse for Anthropic/OpenAI** → The gateway format emits chain metadata (`chain`, `activeModels`, etc.) but Anthropic/OpenAI collapse to the plain `api_error` envelope. A refactor that leaks chain metadata into those formats would change the API. Mitigated by explicit scenarios.
- **`AiChatRouteError` not a `GatewayError`** → If ai-chat errors ever reach chain execution, they'd be misclassified as retryable. Currently latent (ai-chat doesn't use chains). Mitigation: the refactor MAY unify `AiChatRouteError` onto `GatewayError` if low-cost; otherwise left as a noted follow-up. Not required by the spec.
- **`resolveModel` divergence** → Forcing one signature would change status codes (404 vs 503/400) or break chain/session behavior. Mitigated by composable-primitive design (Decision 5).
- **Type widening in unified predicate** → `unknown[]`/`unknown` loses compile-time precision. Mitigated by the predicate's simplicity and full scenario coverage.
- **Behavior-preserving refactor on a 2490-line file** → Any introduced bug breaks existing functionality. Mitigated by running the full suite (`npm test`) after each migration step, not just at the end.

## Open Questions

1. **Should `AiChatRouteError` extend `GatewayError` in this change?** It would make ai-chat errors `instanceof`-recognizable and future-proof chain-execution routing, but ai-chat doesn't currently flow through chain execution, so it is not strictly required to retire `isRouteError`. Recommend: unify if low-cost; otherwise defer and leave a note. (Does not block the spec — the `GatewayError` requirement is scoped to `RouteError` + `isRouteError` removal.)
