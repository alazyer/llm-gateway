# unified-error-handling Specification

## Purpose
A single parameterized error sender and a single tools-detection predicate, replacing three duplicated copies of each. This is a pure refactor — no behavior changes.

## Requirements

### Requirement: Error sender SHALL be a single parameterized function

The gateway SHALL use a single `sendRouteError(reply, error, log, format, requestId?)` function — where `format` is `"gateway" | "anthropic" | "openai"` — instead of the three separate functions `sendError`, `sendAnthropicError`, and `sendOpenAiError`. The function uses a format-strategy design: it SHALL classify the error once across the six error categories (`UpstreamHttpError`, `ChainInactiveError`, `ChainExhaustedError`, `ChainBudgetExceededError`, `RouteError`/`GatewayError`, and the unhandled fallback) and delegate body construction to the format strategy matching `format`. The three original functions SHALL be removed from `src/routes/responses.ts`. The function SHALL produce HTTP responses identical (status code, `content-type` header, and JSON body) to the three original functions for each format and each error category.

#### Scenario: Gateway format matches original sendError output

- **WHEN** `sendRouteError` is called with `format: "gateway"` and an `UpstreamHttpError`
- **THEN** the response body SHALL be `{ error: "Upstream request failed.", upstream: { statusCode, statusText } }`
- **AND** the status code SHALL be the upstream `statusCode`

#### Scenario: Gateway format matches original sendError for RouteError

- **WHEN** `sendRouteError` is called with `format: "gateway"` and a `RouteError`
- **THEN** the response body SHALL be `{ error: <message>, ...<details> }` (details spread at the top level, omitted when absent)
- **AND** the status code SHALL be the `RouteError.statusCode`

#### Scenario: Gateway format matches original sendError for unknown errors

- **WHEN** `sendRouteError` is called with `format: "gateway"` and a generic `Error` matching no other category
- **THEN** the response body SHALL be `{ error: <message> }`
- **AND** the status code SHALL be 500

#### Scenario: Gateway format matches original sendError for ChainInactiveError

- **WHEN** `sendRouteError` is called with `format: "gateway"` and a `ChainInactiveError`
- **THEN** the response body SHALL be `{ error: <message>, chain: <chainName>, activeModels: <n>, totalModels: <n> }`
- **AND** the status code SHALL be 503

#### Scenario: Gateway format matches original sendError for ChainExhaustedError

- **WHEN** `sendRouteError` is called with `format: "gateway"` and a `ChainExhaustedError`
- **THEN** the response body SHALL be `{ error: <message>, chain: <chainName>, modelsTried: <n>, attempts: <attempts> }`
- **AND** the status code SHALL be 502

#### Scenario: Gateway format matches original sendError for ChainBudgetExceededError

- **WHEN** `sendRouteError` is called with `format: "gateway"` and a `ChainBudgetExceededError`
- **THEN** the response body SHALL be `{ error: <message>, chain: <chainName> }`
- **AND** the status code SHALL be 504

#### Scenario: Anthropic format matches original sendAnthropicError output

- **WHEN** `sendRouteError` is called with `format: "anthropic"` and an `UpstreamHttpError`
- **THEN** the response body SHALL be `{ type: "error", error: { type: "api_error", message: "Upstream request failed." } }`
- **AND** the status code SHALL be the upstream `statusCode`

#### Scenario: Anthropic format matches original sendAnthropicError for RouteError

- **WHEN** `sendRouteError` is called with `format: "anthropic"` and a `RouteError` with `statusCode < 500`
- **THEN** the response body SHALL be `{ type: "error", error: { type: "invalid_request_error", message: <message> } }`
- **AND** the status code SHALL be the `RouteError.statusCode`

#### Scenario: Anthropic format matches original sendAnthropicError for RouteError >= 500

- **WHEN** `sendRouteError` is called with `format: "anthropic"` and a `RouteError` with `statusCode >= 500`
- **THEN** the response body SHALL be `{ type: "error", error: { type: "api_error", message: <message> } }`
- **AND** the status code SHALL be the `RouteError.statusCode`

#### Scenario: Anthropic format collapses chain errors to the api_error envelope

- **WHEN** `sendRouteError` is called with `format: "anthropic"` and any of `ChainInactiveError`, `ChainExhaustedError`, or `ChainBudgetExceededError`
- **THEN** the response body SHALL be `{ type: "error", error: { type: "api_error", message: <message> } }` (chain metadata is NOT included)
- **AND** the status code SHALL be 503 for `ChainInactiveError`, 502 for `ChainExhaustedError`, and 504 for `ChainBudgetExceededError`

#### Scenario: Anthropic format matches original sendAnthropicError for unknown errors

- **WHEN** `sendRouteError` is called with `format: "anthropic"` and a generic `Error` matching no other category
- **THEN** the response body SHALL be `{ type: "error", error: { type: "api_error", message: <message> } }`
- **AND** the status code SHALL be 500

#### Scenario: OpenAI format matches original sendOpenAiError output

- **WHEN** `sendRouteError` is called with `format: "openai"` and an `UpstreamHttpError`
- **THEN** the response body SHALL be `{ error: { message: "Upstream request failed.", type: "api_error" } }`
- **AND** the status code SHALL be the upstream `statusCode`

#### Scenario: OpenAI format matches original sendOpenAiError for RouteError

- **WHEN** `sendRouteError` is called with `format: "openai"` and a `RouteError` with `statusCode < 500`
- **THEN** the response body SHALL be `{ error: { message: <message>, type: "invalid_request_error" } }`
- **AND** the status code SHALL be the `RouteError.statusCode`

#### Scenario: OpenAI format matches original sendOpenAiError for RouteError >= 500

- **WHEN** `sendRouteError` is called with `format: "openai"` and a `RouteError` with `statusCode >= 500`
- **THEN** the response body SHALL be `{ error: { message: <message>, type: "api_error" } }`
- **AND** the status code SHALL be the `RouteError.statusCode`

#### Scenario: OpenAI format collapses chain errors to the api_error envelope

- **WHEN** `sendRouteError` is called with `format: "openai"` and any of `ChainInactiveError`, `ChainExhaustedError`, or `ChainBudgetExceededError`
- **THEN** the response body SHALL be `{ error: { message: <message>, type: "api_error" } }` (chain metadata is NOT included)
- **AND** the status code SHALL be 503 for `ChainInactiveError`, 502 for `ChainExhaustedError`, and 504 for `ChainBudgetExceededError`

#### Scenario: OpenAI format matches original sendOpenAiError for unknown errors

- **WHEN** `sendRouteError` is called with `format: "openai"` and a generic `Error` matching no other category
- **THEN** the response body SHALL be `{ error: { message: <message>, type: "api_error" } }`
- **AND** the status code SHALL be 500

#### Scenario: All formats set correct content-type header

- **WHEN** `sendRouteError` is called with any format, including from a streaming path that previously set `text/event-stream` on the reply
- **THEN** the response content-type SHALL be reset to `application/json; charset=utf-8` before the error body is sent

### Requirement: Tools-detection predicate SHALL be a single unified function

The gateway SHALL use a single `requestUsesTools` function instead of three separate `*RequestUsesTools` functions (`responseRequestUsesTools`, `anthropicRequestUsesTools`, `chatCompletionsRequestUsesTools`). The function SHALL accept `{ tools?: unknown[]; tool_choice?: unknown }` and return `boolean`. The three original functions SHALL be removed. The unified predicate SHALL return `true` when the request has a non-empty `tools` array, OR `tool_choice` is present and is neither `undefined` nor the string `"none"` (objects and other non-`"none"` strings count as `true`).

#### Scenario: Tools array is non-empty

- **WHEN** `requestUsesTools` is called with `{ tools: [{ type: "function", name: "fn" }] }`
- **THEN** it SHALL return `true`

#### Scenario: Tools array is empty

- **WHEN** `requestUsesTools` is called with `{ tools: [] }`
- **THEN** it SHALL return `false`

#### Scenario: Tool choice is not "none"

- **WHEN** `requestUsesTools` is called with `{ tool_choice: "auto" }` (no tools array)
- **THEN** it SHALL return `true`

#### Scenario: Tool choice is "none"

- **WHEN** `requestUsesTools` is called with `{ tool_choice: "none" }` (no tools array)
- **THEN** it SHALL return `false`

#### Scenario: Neither tools nor tool_choice

- **WHEN** `requestUsesTools` is called with `{}`
- **THEN** it SHALL return `false`

#### Scenario: Tool choice is a named function object

- **WHEN** `requestUsesTools` is called with `{ tool_choice: { type: "function", function: { name: "fn" } } }` (no tools array)
- **THEN** it SHALL return `true`

### Requirement: Existing error-handling behavior SHALL be preserved

The refactor SHALL be behavior-preserving. All existing integration and unit tests for error responses, chain-executor retryability, and tools-detection SHALL pass without modification of their assertions after the refactor.

#### Scenario: Server integration tests pass unchanged

- **WHEN** `npm test` is run after the refactor
- **THEN** all existing error-handling and route tests SHALL pass with identical assertions

#### Scenario: Build passes with no type errors

- **WHEN** `npm run build` is run after the refactor
- **THEN** it SHALL complete with no TypeScript errors

### Requirement: A shared error base class SHALL be exported and used via instanceof

The gateway SHALL define a `GatewayError` class — carrying `statusCode: number`, `code: string`, `message: string`, and `details?: Record<string, unknown>` — exported from a shared module (not private to `src/routes/responses.ts`). `RouteError` SHALL be defined in terms of `GatewayError` (as a subclass or exported alias) and SHALL remain constructable with its existing `(statusCode, message, details?)` signature. The `isRouteError()` structural-detection function in `src/chain-executor.ts` SHALL be removed and replaced with an `instanceof` check against the exported `GatewayError` (or `RouteError`). Because the class is exported, callers SHALL distinguish route errors via `instanceof` rather than structural duck-typing on `error.name` or `typeof error.statusCode`. `instanceof GatewayError` SHALL match `RouteError` only — it SHALL NOT be widened to cover `UpstreamHttpError`/`UpstreamTimeoutError` or the `Chain*Error` classes, which retain their own retryability classification (see scenario below).

#### Scenario: RouteError is recognized via instanceof from outside its defining module

- **WHEN** a module other than `src/routes/responses.ts` (e.g., `src/chain-executor.ts`) imports `GatewayError` (or `RouteError`) and receives an error thrown by a route handler
- **THEN** it SHALL be able to test `error instanceof GatewayError` and obtain `true` for a route error
- **AND** it SHALL NOT need to inspect `error.name` or `typeof error.statusCode` to classify the error

#### Scenario: The isRouteError structural-detection function is removed

- **WHEN** `src/chain-executor.ts` is inspected after the refactor
- **THEN** the `isRouteError()` function that checks `error.name === "RouteError"` and `typeof error.statusCode === "number"` SHALL be removed
- **AND** the retryability check SHALL instead use `error instanceof GatewayError` (or `error instanceof RouteError`), preserving the existing "route errors are always non-retryable" semantics

#### Scenario: RouteError construction signature is unchanged

- **WHEN** existing code constructs `new RouteError(statusCode, message, details?)`
- **THEN** the call SHALL compile and behave identically to before the refactor

#### Scenario: instanceof GatewayError reachability is scoped to RouteError and does not flip retryability

- **WHEN** the `chain-executor.ts` retryability check (`isRetryableForChain`) classifies an error after the refactor
- **THEN** `error instanceof GatewayError` SHALL match `RouteError` only (route errors remain non-retryable)
- **AND** `UpstreamHttpError` (and its subclass `UpstreamTimeoutError`), `ChainInactiveError`, `ChainExhaustedError`, and `ChainBudgetExceededError` SHALL NOT be `GatewayError` subclasses
- **AND** the `UpstreamHttpError` branch (retryable on 429/502/503/504) and the `Chain*Error`/fallback branches SHALL retain their existing retryability classification unchanged
- **AND** the implementation SHALL NOT widen `instanceof GatewayError` (e.g., by making `UpstreamHttpError` extend `GatewayError`) in a way that would route `UpstreamHttpError` into the non-retryable branch

#### Scenario: UpstreamHttpError and the chain errors remain distinct classes in the sender

- **WHEN** `sendRouteError` classifies an error
- **THEN** `UpstreamHttpError` (and its subclass `UpstreamTimeoutError`), `ChainInactiveError`, `ChainExhaustedError`, and `ChainBudgetExceededError` SHALL each remain distinct classes checked by `instanceof`, and SHALL NOT be merged into `GatewayError`
