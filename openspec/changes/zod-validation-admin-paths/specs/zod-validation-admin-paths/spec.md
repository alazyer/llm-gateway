## Purpose
Define the validation contract for all request-body-accepting endpoints across the gateway: the three inference surfaces (Responses, Anthropic Messages, Chat Completions) and the admin API mutation routes. All SHALL use Zod schemas for structural validation, and all SHALL render validation errors through a single shared `formatZodError` utility producing a consistent error body shape.

## ADDED Requirements

### Requirement: All inference-surface request parsers SHALL use Zod schemas for body validation
The Responses parser (`parseResponseRequest`), Anthropic Messages parser (`parseAnthropicMessagesRequest`), and Chat Completions parser (`parseChatCompletionsRequest`) in `src/routes/request-parsers.ts` SHALL each validate the request body through a Zod schema before normalization. The Responses parser already does this (`requestBodySchema`); the Anthropic Messages and Chat Completions parsers SHALL be migrated from manual `typeof` / `isRecordOrArray` checks to Zod schemas. All three schemas SHALL use `.passthrough()` so unknown fields are preserved for the translator's unknown-field policy (`unknown_field_mode`). The `model` field SHALL be optional at parse time in all three schemas (resolved later by `normalizeOptionalString`), matching the existing Responses-parser pattern. On validation failure, the parser SHALL throw a `RouteError(400, <formatted-message>)` using the shared `formatZodError` utility.

#### Scenario: Anthropic Messages parser validates body structure via Zod
- **WHEN** a `/v1/messages` request is received with a body that is not a JSON object (e.g. a bare string or number)
- **THEN** the gateway SHALL return HTTP 400
- **AND** the error message SHALL be produced by the shared `formatZodError` utility
- **AND** the error SHALL identify the validation failure at the body level

#### Scenario: Anthropic Messages parser validates messages array via Zod
- **WHEN** a `/v1/messages` request body has `messages` that is not a non-empty array
- **THEN** the gateway SHALL return HTTP 400
- **AND** the error message SHALL identify the `messages` field as the failure

#### Scenario: Anthropic Messages parser validates model type via Zod
- **WHEN** a `/v1/messages` request body has `model` set to a non-string value (e.g. a number)
- **THEN** the gateway SHALL return HTTP 400
- **AND** the error message SHALL identify the `model` field as the failure

#### Scenario: Chat Completions parser validates messages array via Zod
- **WHEN** a `/v1/chat/completions` request body has `messages` that is not a non-empty array
- **THEN** the gateway SHALL return HTTP 400
- **AND** the error message SHALL identify the `messages` field as the failure

#### Scenario: Chat Completions parser validates stream type via Zod
- **WHEN** a `/v1/chat/completions` request body has `stream` set to a non-boolean value
- **THEN** the gateway SHALL return HTTP 400
- **AND** the error message SHALL identify the `stream` field as the failure

#### Scenario: Chat Completions parser validates tools type via Zod
- **WHEN** a `/v1/chat/completions` request body has `tools` set to a non-array value
- **THEN** the gateway SHALL return HTTP 400
- **AND** the error message SHALL identify the `tools` field as the failure

#### Scenario: Valid Anthropic Messages request passes Zod validation unchanged
- **WHEN** a `/v1/messages` request body contains a valid `model`, `messages` array, `max_tokens`, `stream`, and `system` field
- **THEN** the gateway SHALL accept the request (HTTP 200/4xx from upstream, not 400 from parser)
- **AND** the normalized request SHALL contain the same fields as before the migration

#### Scenario: Valid Chat Completions request passes Zod validation unchanged
- **WHEN** a `/v1/chat/completions` request body contains a valid `model`, `messages` array, and `stream`
- **THEN** the gateway SHALL accept the request
- **AND** the normalized request SHALL contain the same fields as before the migration

#### Scenario: Unknown fields pass through Zod validation to the translator
- **WHEN** a `/v1/messages` request body includes an unrecognized field `foo: "bar"` alongside valid required fields
- **THEN** the gateway SHALL NOT reject the request at parse time for the unknown field
- **AND** the unknown field SHALL be preserved in the parsed output (`.passthrough()`)
- **AND** the translator's `unknown_field_mode` policy SHALL govern the unknown field

### Requirement: A single shared formatZodError utility SHALL render all Zod validation errors
A single `formatZodError` function SHALL be the sole renderer of Zod validation errors across the three inference-surface parsers and the admin API routes. The function SHALL accept a `z.ZodError` and produce a human-readable string in the format: `"Invalid request: <path>: <message>; <path>: <message>; ..."`, where `<path>` is the dot-joined field path (or `"body"` when empty) and `<message>` is the Zod issue message. Each surface's error-response builder SHALL wrap this string into its native error envelope. The three existing local `formatZodError` functions (in `request-parsers.ts`, `admin.ts`, `admin-workspaces.ts`) SHALL be replaced by imports of this shared utility.

#### Scenario: Zod error with a single field failure
- **WHEN** a Zod schema fails with one issue on the `messages` field
- **THEN** `formatZodError` SHALL return `"Invalid request: messages: <zod-issue-message>"`

#### Scenario: Zod error with multiple field failures
- **WHEN** a Zod schema fails with issues on `model` and `messages`
- **THEN** `formatZodError` SHALL return `"Invalid request: model: <message>; messages: <message>"`

#### Scenario: Zod error with a root-level body issue
- **WHEN** a Zod schema fails with an issue at the root level (empty path)
- **THEN** `formatZodError` SHALL render the path as `"body"`

#### Scenario: Inference-surface validation error renders in the surface's native error envelope
- **WHEN** a Zod validation fails on any of the three inference surfaces
- **THEN** the HTTP 400 response body SHALL contain `{ "error": { "message": <formatZodError output>, "type": "invalid_request_error" } }` (or the surface's equivalent envelope, populated by `sendRouteError`)

#### Scenario: Admin API validation error renders in the admin error envelope
- **WHEN** a Zod validation fails on an admin API mutation endpoint
- **THEN** the HTTP 400 response body SHALL contain `{ "error": { "message": <formatZodError output>, "type": "invalid_request_error" } }`

### Requirement: Admin API mutation endpoints SHALL use Zod schemas via the shared parseBody helper
The admin model/chain/gateway-config mutation routes in `src/routes/admin.ts` and the workspace/token/member mutation routes in `src/routes/admin-workspaces.ts` SHALL validate every request body through a Zod schema via the shared `parseBody` helper (admin.ts) or inline `safeParse` (admin-workspaces.ts). The existing Zod schemas (`createModelSchema`, `updateModelSchema`, `createChainSchema`, `updateChainSchema`, `patchGatewayConfigSchema`, `createWorkspaceSchema`, `updateWorkspaceSchema`, `modelConfigSchema`, `createTokenSchema`, `updateMemberSchema`) are already in place and SHALL be preserved. The `formatZodError` used by both files SHALL be the shared utility.

#### Scenario: Admin model create with invalid body returns structured error
- **WHEN** a `POST /admin/models` request body is missing the required `name` field
- **THEN** the gateway SHALL return HTTP 400
- **AND** the error message SHALL be produced by the shared `formatZodError` utility
- **AND** the error SHALL identify the `name` field as the failure

#### Scenario: Admin chain create with invalid body returns structured error
- **WHEN** a `POST /admin/chains` request body has `models` that is an empty array
- **THEN** the gateway SHALL return HTTP 400
- **AND** the error message SHALL identify the `models` field as the failure

#### Scenario: Admin gateway-config patch with invalid body returns structured error
- **WHEN** a `PATCH /admin/database` request body has `request_timeout_ms` set to a negative number
- **THEN** the gateway SHALL return HTTP 400
- **AND** the error message SHALL identify the `request_timeout_ms` field as the failure

#### Scenario: Admin workspace create with invalid body returns structured error
- **WHEN** a `POST /admin/workspaces` request body is missing the required `displayName` field
- **THEN** the gateway SHALL return HTTP 400
- **AND** the error message SHALL be produced by the shared `formatZodError` utility

## MODIFIED Requirements

### Requirement: /responses requests SHALL translate to internal Chat Completions requests
The gateway SHALL translate `/responses` request payloads into internal Chat Completions request shape before upstream dispatch. **Modification:** the Responses parser's local `formatZodError` SHALL be replaced by the shared `formatZodError` utility. The existing `requestBodySchema` and `.passthrough()` mode are unchanged.

#### Scenario: Responses input maps to chat message list
- **WHEN** `/responses` request includes supported `input` or `instructions`
- **THEN** the gateway SHALL construct equivalent Chat Completions `messages`

#### Scenario: Responses validation error uses shared formatZodError
- **WHEN** a `/responses` request body fails Zod validation
- **THEN** the error message SHALL be produced by the shared `formatZodError` utility
- **AND** the error SHALL identify the failing field(s)

### Requirement: Admin API endpoints SHALL be prefixed with /admin and authenticated
All admin API endpoints SHALL be prefixed with `/admin` and require authentication. **Modification:** the `formatZodError` in `src/routes/admin.ts` SHALL be replaced by the shared `formatZodError` utility. The existing Zod schemas and `parseBody` helper are unchanged; only the error formatter import changes.

#### Scenario: Admin list models with status filter
- **WHEN** admin calls `GET /admin/models?status=active`
- **THEN** response includes only active models

#### Scenario: Admin validation error uses shared formatZodError
- **WHEN** an admin mutation endpoint receives an invalid body
- **THEN** the 400 error message SHALL be produced by the shared `formatZodError` utility
