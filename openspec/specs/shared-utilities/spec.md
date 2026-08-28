# shared-utilities Specification

## Purpose
TBD - created by archiving change robustness-hardening. Update Purpose after archive.

## Requirements

### Requirement: Shared validation utilities SHALL be provided from a single module
The gateway SHALL export `isRecord`, `expectString`, `expectNumber`, `expectBoolean`, and `toErrorMessage` from a single `src/shared.ts` module. All other modules SHALL import these from the shared module instead of defining their own copies.

#### Scenario: Translation modules use shared utilities
- **WHEN** any translation or stream module needs `isRecord`, `expectString`, `expectNumber`, or similar
- **THEN** it SHALL import from `src/shared.ts` and SHALL NOT define its own local version

#### Scenario: Shared utilities are type-safe
- **WHEN** shared utilities are used
- **THEN** they SHALL preserve the same TypeScript type signatures as the current inline versions

### Requirement: Shared SSE formatting utilities SHALL be provided from a single module

The gateway SHALL export `formatSseEvent` and `extractDataFrame` from a single `src/shared.ts` module. All stream translator modules SHALL import these from the shared module. The gateway SHALL additionally export a `setSseHeaders(reply)` helper from the shared module that sets the `text/event-stream; charset=utf-8` content-type on a Fastify reply. All route handlers and stream paths SHALL import and use `setSseHeaders` instead of calling `reply.type("text/event-stream; charset=utf-8")` inline.

#### Scenario: Stream translators use shared SSE utilities

- **WHEN** a stream translator module needs `formatSseEvent` or `extractDataFrame`
- **THEN** it SHALL import from `src/shared.ts` and SHALL NOT define its own local version

#### Scenario: SSE formatting produces identical output

- **WHEN** the shared `formatSseEvent` and `extractDataFrame` are used
- **THEN** they SHALL produce identical output to the current inline versions

#### Scenario: Route handlers use the shared SSE-header helper

- **WHEN** a route handler or stream path needs to set the SSE content-type on a reply
- **THEN** it SHALL call `setSseHeaders(reply)` imported from the shared module and SHALL NOT inline the literal `reply.type("text/event-stream; charset=utf-8")` call

#### Scenario: SSE-header helper sets the exact content-type

- **WHEN** `setSseHeaders(reply)` is called
- **THEN** the reply content-type SHALL be set to `text/event-stream; charset=utf-8`, identical to the current inline calls

### Requirement: Model resolution SHALL be consolidated into shared modules used by both route surfaces

The gateway SHALL consolidate the duplicated `resolveModel` and `ensureModelRuntimeReady` functions, which today exist under the same names in both `src/routes/responses.ts` (`responses.ts:749`, `responses.ts:800`) and `src/routes/ai-chat.ts` (`ai-chat.ts:455`, `ai-chat.ts:845`) with divergent signatures, return types, error classes, and status codes. The consolidation SHALL preserve each surface's observable behavior exactly. The two `resolveModel` functions have materially different semantics (`responses.ts` supports `chain-` model resolution and returns `GatewayModelConfig | ChainDescriptor`, throwing `RouteError` 404; `ai-chat.ts` resolves an active model with session/client precedence and returns `{ model, stampedModel }`, throwing `AiChatRouteError` 503/400). Because a single shared `resolveModel` returning one type cannot throw two different status codes for the same "unknown model" input without a caller-supplied error factory or caller-side catch-and-rewrap, the consolidation SHALL use a shared core plus thin per-surface wrappers: a shared `resolveModelCore` (and shared primitives such as `findConfiguredModel`, `findChain`, `filterActiveModels`) returns a neutral result describing the match/no-match state WITHOUT throwing a surface-specific error; each route surface keeps a thin `resolveModel` wrapper that calls the shared core and, on a no-match, throws ITS OWN error type and status code (`RouteError` 404 for `responses.ts`; `AiChatRouteError` 503/400 for `ai-chat.ts`). Each surface SHALL import the shared core/primitives and SHALL NOT define its own duplicated lookup logic.

#### Scenario: A shared resolveModelCore returns a neutral match/no-match result without throwing a surface-specific error

- **WHEN** the shared `resolveModelCore` (or its shared primitives `findConfiguredModel` / `findChain` / `filterActiveModels`) is called with a model name that is not found, a chain name that is not found, or an empty/inactive model set
- **THEN** it SHALL return a neutral no-match result (e.g. `undefined` / a discriminated `not-found` value) rather than throwing `RouteError` or `AiChatRouteError`
- **AND** it SHALL leave the decision of which error type and status code to throw to the calling surface's thin wrapper

#### Scenario: resolveModel is a thin per-surface wrapper over the shared core in both surfaces

- **WHEN** `src/routes/responses.ts` or `src/routes/ai-chat.ts` resolves a model after the refactor
- **THEN** its `resolveModel` SHALL be a thin wrapper that calls the shared `resolveModelCore`/primitives, and on a no-match SHALL throw its own surface's error type and status code
- **AND** it SHALL NOT contain duplicated lookup logic (chain resolution, active-model filter, configured-model lookup) that belongs in the shared core
- **AND** neither surface SHALL define its own local copy of the shared primitives

#### Scenario: The responses.ts model-resolution behavior is preserved

- **WHEN** the `responses.ts` `resolveModel` wrapper is used by the Responses/Anthropic/OpenAI route surfaces
- **THEN** it SHALL support `chain-` model names (returning the chain descriptor), return the configured `GatewayModelConfig` for a known model, return the single configured model when none is requested, and throw a `RouteError`/`GatewayError` with `statusCode` 404 for unknown models, unknown chains, and the no-model case — identical to the current `responses.ts:749` behavior

#### Scenario: The ai-chat.ts model-resolution behavior is preserved

- **WHEN** the `ai-chat.ts` `resolveModel` wrapper is used by the ai-chat route surface
- **THEN** it SHALL filter to active models (excluding explicit `inactive`), apply session/client/default precedence, return `{ model, stampedModel }`, throw with `statusCode` 503 when no active model is configured, and throw with `statusCode` 400 for a requested model that is not available — identical to the current `ai-chat.ts:455` behavior

#### Scenario: ensureModelRuntimeReady is consolidated and behavior is preserved

- **WHEN** either route surface checks that a model has runtime configuration
- **THEN** it SHALL use a shared `ensureModelRuntimeReady` helper that throws when `baseUrl` or `apiKey` is missing, with `statusCode` 500 and the existing message, preserving each surface's error-class and observable behavior
