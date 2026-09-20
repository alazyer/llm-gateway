## Purpose

Eliminate eight duplication clusters across `src/auth.ts`, `src/workspace/auth.ts`, `src/routes/ai-chat.ts`, `src/workspace/storage.ts`, `src/runtime-config.ts`, `src/routes/admin.ts`, and `src/routes/model-records.ts`. Each duplicated function SHALL exist in exactly one canonical location; all former duplicate sites SHALL import from the canonical source. Pure deduplication — no behavior or API changes.

## ADDED Requirements

### Requirement: `extractAuthToken` SHALL exist in exactly one location
The gateway SHALL provide a single `extractAuthToken(request: FastifyRequest): string | undefined` in `src/auth-utils.ts` that parses `x-api-key` and `Authorization: Bearer` headers (string and array variants) into a token string. Both `src/auth.ts` and `src/workspace/auth.ts` SHALL import this function from `src/auth-utils.ts` and SHALL NOT define their own copies (including under different names such as `extractWorkspaceToken`).

#### Scenario: x-api-key header (string) extracts the trimmed value
- **WHEN** a request carries `x-api-key: " my-token "` (string, with whitespace)
- **THEN** `extractAuthToken` SHALL return `"my-token"`

#### Scenario: x-api-key header (array) extracts the first element
- **WHEN** a request carries `x-api-key: ["first-token", "second-token"]`
- **THEN** `extractAuthToken` SHALL return `"first-token"`

#### Scenario: Bearer token in Authorization header extracts the token
- **WHEN** a request carries `Authorization: "Bearer my-bearer-token"`
- **THEN** `extractAuthToken` SHALL return `"my-bearer-token"`

#### Scenario: Empty Bearer token returns undefined
- **WHEN** a request carries `Authorization: "Bearer "`
- **THEN** `extractAuthToken` SHALL return `undefined`

#### Scenario: No auth headers returns undefined
- **WHEN** a request carries neither `x-api-key` nor `Authorization`
- **THEN** `extractAuthToken` SHALL return `undefined`

#### Scenario: Workspace auth uses the same extraction as gateway auth
- **WHEN** `registerWorkspaceAuth` extracts a token from a request
- **THEN** it SHALL call the shared `extractAuthToken` from `src/auth-utils.ts`
- **AND** the extraction behavior SHALL be identical to the gateway auth hook's extraction

### Requirement: `sendAuthError` SHALL exist in exactly one location
The gateway SHALL provide a single `sendAuthError(reply: FastifyReply, request: FastifyRequest): FastifyReply` in `src/auth-utils.ts`. Both `src/auth.ts` and `src/workspace/auth.ts` SHALL import this function and SHALL NOT define their own copies. The function SHALL emit a 401 response in the Anthropic envelope (`{ type: "error", error: { type: "authentication_error", message: "Invalid or missing authentication token." } }`) for `/v1/messages` and `/v1/messages/count_tokens` paths, and the OpenAI envelope (`{ error: { message: "Invalid or missing authentication token.", type: "authentication_error" } }`) for all other paths. The Anthropic-path detection (`isAnthropicMessagesPath`) SHALL be a private helper inside `src/auth-utils.ts`, not exported — `sendAuthError` is its only consumer. Both auth hooks SHALL use the call pattern `return sendAuthError(reply, request)` to avoid a discarded-return-value smell.

#### Scenario: Anthropic path receives Anthropic-style error envelope
- **WHEN** `sendAuthError` is called for a request to `/v1/messages`
- **THEN** the reply SHALL be HTTP 401 with body `{ type: "error", error: { type: "authentication_error", message: "Invalid or missing authentication token." } }`

#### Scenario: Anthropic count_tokens path receives Anthropic-style error envelope
- **WHEN** `sendAuthError` is called for a request to `/v1/messages/count_tokens`
- **THEN** the reply SHALL be HTTP 401 with the Anthropic-style envelope

#### Scenario: Non-Anthropic path receives OpenAI-style error envelope
- **WHEN** `sendAuthError` is called for a request to `/v1/chat/completions`
- **THEN** the reply SHALL be HTTP 401 with body `{ error: { message: "Invalid or missing authentication token.", type: "authentication_error" } }`

#### Scenario: Query string does not affect path detection
- **WHEN** `sendAuthError` is called for a request to `/v1/messages?foo=bar`
- **THEN** the reply SHALL use the Anthropic-style envelope (the query string is stripped before path comparison)

#### Scenario: Both auth modules produce identical error responses
- **WHEN** the same request is rejected by the gateway auth hook and the workspace auth hook
- **THEN** both SHALL emit the identical HTTP status code and response body

#### Scenario: Both auth hooks use the `return sendAuthError(reply, request)` pattern
- **WHEN** the gateway auth hook and the workspace auth hook reject a request
- **THEN** both SHALL use the call pattern `return sendAuthError(reply, request)`
- **AND** SHALL NOT use the pattern `sendAuthError(reply, request); return reply;` (discarded return value)

#### Scenario: `isAnthropicMessagesPath` is a private helper, not exported
- **WHEN** the source of `src/auth-utils.ts` is inspected
- **THEN** `isAnthropicMessagesPath` SHALL be a private (non-exported) function used only by `sendAuthError`
- **AND** it SHALL NOT be exported (no other module consumes it)

### Requirement: `isAuthSkippedPath` SHALL exist in exactly one location
The gateway SHALL provide a single `isAuthSkippedPath(url: string, method?: string): boolean` in `src/auth-utils.ts`. Both `src/auth.ts` and `src/workspace/auth.ts` SHALL import this function and SHALL NOT define their own copies (including under different names such as `isAuthSkippedRoute`). The function SHALL return `true` for `OPTIONS` requests (when `method` is provided), for the gateway skip set (`/healthz`, `/models`, `/v1/models`, `/ws/copilot-proxy`, `/metrics`), and for model-detail routes (`/models/:model`, `/v1/models/:model`). The module `src/auth.ts` SHALL re-export `extractAuthToken` and `isAuthSkippedPath` from `src/auth-utils.ts` so that existing importers (notably `src/app.ts`, which imports both from `./auth.js`) continue to resolve without modification.

#### Scenario: Skip URLs bypass auth
- **WHEN** `isAuthSkippedPath` is called with `"/healthz"`
- **THEN** it SHALL return `true`

#### Scenario: Model detail routes bypass auth
- **WHEN** `isAuthSkippedPath` is called with `"/models/gpt-4o"`
- **THEN** it SHALL return `true`

#### Scenario: V1 model detail routes bypass auth
- **WHEN** `isAuthSkippedPath` is called with `"/v1/models/gpt-4o"`
- **THEN** it SHALL return `true`

#### Scenario: OPTIONS requests bypass auth when method is provided
- **WHEN** `isAuthSkippedPath` is called with `("/v1/chat/completions", "OPTIONS")`
- **THEN** it SHALL return `true`

#### Scenario: Non-skipped paths do not bypass auth
- **WHEN** `isAuthSkippedPath` is called with `"/v1/chat/completions"`
- **THEN** it SHALL return `false`

#### Scenario: Query string is stripped before comparison
- **WHEN** `isAuthSkippedPath` is called with `"/healthz?check=full"`
- **THEN** it SHALL return `true` (the query string is not part of the path comparison)

#### Scenario: Gateway auth hook passes only the URL (no method)
- **WHEN** the gateway auth hook calls `isAuthSkippedPath(request.url)` without a method argument
- **THEN** `OPTIONS` SHALL NOT be treated as skipped by this function alone (the gateway hook checks `OPTIONS` separately before calling)
- **AND** the path-based skip checks SHALL still apply

#### Scenario: `auth.ts` re-exports `extractAuthToken` and `isAuthSkippedPath`
- **WHEN** `src/app.ts` imports `{ extractAuthToken, isAuthSkippedPath }` from `./auth.js`
- **THEN** the import SHALL continue to resolve, because `auth.ts` re-exports both from `./auth-utils.js`
- **AND** `app.ts` SHALL NOT require modification

### Requirement: `nowMillis` SHALL be imported from `src/shared.ts`, not redefined locally
The gateway SHALL define `nowMillis()` in exactly one location: `src/shared.ts`. All modules including `src/routes/ai-chat.ts` SHALL import `nowMillis` from `src/shared.ts` and SHALL NOT define local copies.

#### Scenario: ai-chat.ts uses the shared nowMillis
- **WHEN** `ai-chat.ts` calls `nowMillis()`
- **THEN** it SHALL resolve to the imported `nowMillis` from `src/shared.ts`
- **AND** no local `function nowMillis()` declaration SHALL exist in `ai-chat.ts`

### Requirement: `formatSseEvent` SHALL be the single SSE event formatter
The gateway SHALL define `formatSseEvent(event: string, data: unknown): string` in `src/shared.ts`. `src/routes/ai-chat.ts` SHALL import and use this function and SHALL NOT define a local `sseEvent` or any other SSE-formatting duplicate.

#### Scenario: ai-chat.ts uses the shared formatSseEvent
- **WHEN** `ai-chat.ts` formats an SSE event
- **THEN** it SHALL call `formatSseEvent` imported from `src/shared.ts`
- **AND** no local `function sseEvent(...)` declaration SHALL exist in `ai-chat.ts`

#### Scenario: The shared function accepts any data type
- **WHEN** `formatSseEvent` is called with `data` of type `Record<string, unknown>` (the former `sseEvent` param type)
- **THEN** it SHALL produce the identical SSE string as the former local `sseEvent` would have, because `Record<string, unknown>` is assignable to `unknown`

### Requirement: `randomBytes` SHALL use `node:crypto.randomBytes` directly
`src/workspace/storage.ts` SHALL import `randomBytes` from `node:crypto` and SHALL NOT define a local `randomBytes` function. The `randomFillSync` import SHALL be removed if it is not used elsewhere in the file.

#### Scenario: Token generation uses node:crypto randomBytes
- **WHEN** `createTokenValue()` in `storage.ts` generates a random token
- **THEN** it SHALL call `randomBytes` imported from `node:crypto`
- **AND** the generated token SHALL be byte-identical in distribution and length to the pre-change behavior (24 bytes, base64url-encoded)

#### Scenario: No local randomBytes wrapper exists
- **WHEN** the source of `storage.ts` is inspected
- **THEN** no `function randomBytes(n: number): Buffer` declaration SHALL exist
- **AND** `randomFillSync` SHALL NOT appear in the import list (unless used by another function in the file, which it is not)

### Requirement: `parseModelFilter` SHALL exist in exactly one location
The gateway SHALL define `parseModelFilter` in exactly one location: `src/runtime-config.ts`. `src/routes/admin.ts` SHALL import it from `src/runtime-config.ts` and SHALL NOT define its own copy. The canonical signature SHALL accept `unknown` (the more general type), covering both the runtime-config `CopilotImportModelFilter | string` and admin `unknown` call sites.

#### Scenario: Valid JSON string with include and exclude arrays
- **WHEN** `parseModelFilter` is called with `'{"include":["gpt-4"],"exclude":["gpt-3.5"]}'`
- **THEN** it SHALL return `{ include: ["gpt-4"], exclude: ["gpt-3.5"] }`

#### Scenario: Already-parsed object
- **WHEN** `parseModelFilter` is called with `{ include: ["gpt-4"] }`
- **THEN** it SHALL return `{ include: ["gpt-4"] }`

#### Scenario: Invalid JSON string falls back to empty filter
- **WHEN** `parseModelFilter` is called with `"not json"`
- **THEN** it SHALL return `{}`

#### Scenario: Non-object JSON falls back to empty filter
- **WHEN** `parseModelFilter` is called with `"[1,2,3]"`
- **THEN** it SHALL return `{}`

#### Scenario: admin.ts imports parseModelFilter from runtime-config
- **WHEN** `admin.ts` parses a model filter from a DB row
- **THEN** it SHALL call `parseModelFilter` imported from `src/runtime-config.ts`

### Requirement: `parseStringArray` / `toStringArray` SHALL exist in exactly one location
The gateway SHALL define a single string-array coercion function in `src/runtime-config.ts`. Whether named `toStringArray` (the runtime-config name) or `parseStringArray` (the admin name), exactly one definition SHALL exist. `src/routes/admin.ts` SHALL import from `src/runtime-config.ts` and SHALL NOT define its own copy. The canonical function SHALL validate array elements: an array containing non-string elements SHALL return `[]` (the stricter `admin.ts` behavior), not pass the array through unchanged. This preserves the admin path's defensive validation without breaking the runtime-config call site (which only passes `string[] | string` from `GatewayConfigView.copilotProxyAllowedPrefixes` — never a non-string array).

#### Scenario: Already-parsed array of strings passes through
- **WHEN** the function is called with `["a", "b"]`
- **THEN** it SHALL return `["a", "b"]`

#### Scenario: JSON string array is parsed
- **WHEN** the function is called with `'["a","b"]'`
- **THEN** it SHALL return `["a", "b"]`

#### Scenario: Non-array JSON falls back to empty array
- **WHEN** the function is called with `'{"a":1}'`
- **THEN** it SHALL return `[]`

#### Scenario: Invalid JSON string falls back to empty array
- **WHEN** the function is called with `"not json"`
- **THEN** it SHALL return `[]`

#### Scenario: Non-string, non-array value falls back to empty array
- **WHEN** the function is called with `42`
- **THEN** it SHALL return `[]`

#### Scenario: Array with non-string elements falls back to empty array
- **WHEN** the function is called with `[1, 2, 3]`
- **THEN** it SHALL return `[]` (the stricter `admin.ts` behavior — validates elements with `.every((v) => typeof v === "string")`)

#### Scenario: admin.ts imports the shared function from runtime-config
- **WHEN** `admin.ts` coerces a stored value to a string array
- **THEN** it SHALL call the function imported from `src/runtime-config.ts`

### Requirement: `baseInstructions` SHALL be a single constant
`src/routes/model-records.ts` SHALL define `baseInstructions` as a module-level constant (e.g. `const BASE_INSTRUCTIONS = "..."`) referenced by all `create*ModelRecord` functions. The string literal SHALL NOT be repeated in the file.

#### Scenario: All three model-record builders reference the same constant
- **WHEN** `createModelRecord`, `createCopilotModelRecord`, and `createChainModelRecord` each set `base_instructions`
- **THEN** each SHALL reference the same module-level constant
- **AND** the string literal `"You are a helpful AI assistant..."` SHALL appear exactly once in `model-records.ts`

### Requirement: No public API behavior SHALL change — pure refactor
The consolidation SHALL be a pure refactoring. No HTTP route, request/response schema, error format, header, status code, SSE event sequence, or configuration behavior SHALL change. All existing tests SHALL pass without modification (import-path updates in test files are permitted).

#### Scenario: All existing tests pass unchanged
- **WHEN** the full test suite is run after the consolidation
- **THEN** every test SHALL pass with the same assertions
- **AND** no test SHALL require modification of expected values, status codes, or response bodies (only import paths may change)

#### Scenario: The three inference endpoints respond identically
- **WHEN** a chat request with prompt `"Hi"` is sent to `/v1/responses`, `/v1/messages`, and `/v1/chat/completions`
- **THEN** all three SHALL return a successful response, identical to pre-change behavior

#### Scenario: Auth rejection behavior is unchanged
- **WHEN** a request without a valid token is sent to any protected endpoint
- **THEN** the 401 response body and status code SHALL be identical to pre-change behavior for both gateway-auth and workspace-auth paths
