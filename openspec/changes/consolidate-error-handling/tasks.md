## 1. Shared error base class

- [ ] 1.1 Create `src/errors.ts` defining `class GatewayError extends Error` with `statusCode: number`, `code: string`, `details?: Record<string, unknown>` and verify it compiles (`npm run build`)
- [ ] 1.2 Define `class RouteError extends GatewayError` in `src/errors.ts` preserving the `(statusCode, message, details?)` constructor and `this.name = "RouteError"`, re-export from `src/routes/responses.ts`, and verify `new RouteError(400, "x")` satisfies `instanceof GatewayError` (unit test)
- [ ] 1.3 Replace the local `RouteError` definition in `src/routes/responses.ts` (`responses.ts:155`) with an import from `src/errors.ts`; verify `npm run build` and `npm test` both pass

## 2. Retire isRouteError duck-typing

- [ ] 2.1 In `src/chain-executor.ts`, replace the `isRouteError(error)` call at `chain-executor.ts:97` with `error instanceof GatewayError` (or `instanceof RouteError`), preserving "route errors are always non-retryable" semantics; verify the chain-executor retry tests pass
- [ ] 2.2 Delete the `isRouteError()` function at `chain-executor.ts:572` and its duck-typing comment; verify `npm run build` passes

## 3. Shared SSE-header helper

- [ ] 3.1 Add `setSseHeaders(reply)` to the shared module (`src/shared.ts`) that sets `text/event-stream; charset=utf-8`; verify it compiles
- [ ] 3.2 Replace the 10 inline `reply.type("text/event-stream; charset=utf-8")` call sites in `src/routes/responses.ts` (and any in `src/routes/ai-chat.ts`) with `setSseHeaders(reply)`; verify SSE stream tests pass unchanged

## 4. Shared model resolution

- [ ] 4.1 Add a shared `resolveModelCore` plus primitives (`findConfiguredModel`, `findChain`, `filterActiveModels`) to a shared module; the core SHALL return a neutral match/no-match result (e.g. `undefined` on miss) WITHOUT throwing a surface-specific error; verify it compiles
- [ ] 4.2 Add a shared `ensureModelRuntimeReady(model)` helper that throws when `baseUrl`/`apiKey` is missing (status 500, existing message); verify it compiles
- [ ] 4.3 Convert `src/routes/responses.ts` `resolveModel` (at 749) into a thin wrapper over the shared core that, on a no-match, throws `RouteError`/`GatewayError` 404; replace inline `ensureModelRuntimeReady` (at 800) with the shared import; preserve chain support and the `GatewayModelConfig | ChainDescriptor` return; verify Responses/Anthropic/OpenAI route tests pass
- [ ] 4.4 Convert `src/routes/ai-chat.ts` `resolveModel` (at 455) into a thin wrapper over the shared core that, on no-active-model, throws `AiChatRouteError` 503 and on model-not-available throws 400; replace inline `ensureModelRuntimeReady` (at 845) with the shared import; preserve the active-model filter, session/client precedence, and `{model, stampedModel}` return; verify ai-chat route tests pass
- [ ] 4.5 Add unit tests for `resolveModelCore`/primitives (returning neutral no-match, not throwing), both surfaces' wrappers (404 for responses; 503/400 for ai-chat), and `ensureModelRuntimeReady` (500 runtime-not-ready); verify the tests pass

## 5. Unified tools-detection predicate

- [ ] 5.1 Add `requestUsesTools({ tools?, tool_choice? }): boolean` to the shared module implementing the converged logic (non-empty `tools` array OR `tool_choice` present and not `undefined` and not the string `"none"`); verify it compiles
- [ ] 5.2 Replace `responseRequestUsesTools`, `anthropicRequestUsesTools`, and `chatCompletionsRequestUsesTools` call sites in `src/routes/responses.ts` with `requestUsesTools`, and delete the three old predicates (`responses.ts:1371,1383,1399`); verify `npm run build` passes
- [ ] 5.3 Add unit tests for `requestUsesTools` covering: non-empty tools, empty tools, `tool_choice: "auto"`, `tool_choice: "none"`, neither present, named-function object, and `tool_choice: undefined`; verify the tests pass

## 6. Single parameterized error sender

- [ ] 6.1 Add pure format builders `formatGatewayError`, `formatAnthropicError`, `formatOpenAiError` to a shared module, each taking classified error info and returning the exact response body for its format across all six error categories; verify each compiles
- [ ] 6.2 Add `sendRouteError(reply, error, log, format, requestId?)` that resets content-type to `application/json; charset=utf-8`, classifies across the six categories in branch order (`UpstreamHttpError` → `ChainInactiveError` → `ChainExhaustedError` → `ChainBudgetExceededError` → `RouteError`/`GatewayError` → fallback), logs at the current severity, and delegates to the matching format builder; verify it compiles
- [ ] 6.3 Replace all `sendError` / `sendAnthropicError` / `sendOpenAiError` call sites in `src/routes/responses.ts` with `sendRouteError(..., "gateway"|"anthropic"|"openai", ...)`, and delete the three old sender functions (`responses.ts:1093,1176,1272`); verify `npm run build` passes
- [ ] 6.4 Add unit tests for `sendRouteError` covering every format × category × status-band scenario in the spec (gateway/anthropic/openai × UpstreamHttpError/ChainInactive(503)/ChainExhausted(502)/ChainBudgetExceeded(504)/RouteError<500/RouteError>=500/generic 500), asserting exact status code, content-type, and JSON body — including the gateway-format `details` top-level spread and the Anthropic/OpenAI chain-error collapse; verify the tests pass

## 7. Verification gates

- [ ] 7.1 Run `npm run build` and confirm no TypeScript errors
- [ ] 7.2 Run `npm test` and confirm all existing tests pass with identical assertions (no test modifications beyond import updates)
- [ ] 7.3 Confirm the error-body shapes are byte-identical pre/post via the existing error-handling integration tests and the new `sendRouteError` unit tests; both must pass
- [ ] 7.4 Run `openspec validate consolidate-error-handling --strict` and confirm the change is valid
