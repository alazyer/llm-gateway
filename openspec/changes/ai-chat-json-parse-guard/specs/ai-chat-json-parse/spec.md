# ai-chat-json-parse Specification

## Purpose

Guard the `JSON.parse(upstream.body)` call at `src/routes/ai-chat.ts:1125` in the non-streaming AI Chat success path. When the upstream returns a 200 status with a non-JSON body, the parse SHALL be caught and surfaced as a 502 Bad Gateway with a descriptive error, rather than propagating as an unhandled `SyntaxError` that falls through to a generic 500.

## ADDED Requirements

### Requirement: Non-streaming upstream response JSON.parse SHALL be guarded with try/catch

The `JSON.parse(upstream.body)` call at `src/routes/ai-chat.ts:1125` (non-streaming success path, after `upstream.statusCode < 400` check) SHALL be wrapped in a `try/catch` block. The catch SHALL handle `SyntaxError` (and only `SyntaxError`) thrown by `JSON.parse`. Other error types SHALL be re-thrown to preserve existing crash behavior for unexpected errors.

#### Scenario: Malformed upstream 200 response produces 502 Bad Gateway

- **WHEN** the upstream returns HTTP 200 with a body that is not valid JSON (e.g., HTML error page, plain text, truncated response)
- **THEN** the `JSON.parse` SHALL throw a `SyntaxError`
- **AND** the catch block SHALL catch the `SyntaxError`
- **AND** the handler SHALL return a 502 Bad Gateway response via `sendRouteError` with the `ai-chat` format
- **AND** the error code SHALL be `UPSTREAM_INVALID_RESPONSE`
- **AND** the error message SHALL indicate the upstream returned an invalid response
- **AND** the `retryable` field SHALL be `false` (a misconfigured upstream is not a transient failure)

#### Scenario: Valid JSON response is unaffected

- **WHEN** the upstream returns HTTP 200 with a valid JSON body
- **THEN** the `JSON.parse` SHALL succeed
- **AND** the existing response handling (choices extraction, usage recording, message persistence, audit event) SHALL proceed identically to the current behavior
- **AND** no error response SHALL be sent

#### Scenario: Non-SyntaxError from JSON.parse is re-thrown

- **WHEN** `JSON.parse` throws an error that is not a `SyntaxError` (extremely unlikely, but possible if a custom `JSON` shim is installed)
- **THEN** the catch block SHALL re-throw the error
- **AND** the existing error handling (Fastify's generic 500 handler) SHALL apply

### Requirement: The 502 error response SHALL use a new UPSTREAM_INVALID_RESPONSE code

The `AiChatRouteError` constructed in the catch block SHALL use:
- HTTP status code `502`
- Error code `UPSTREAM_INVALID_RESPONSE`
- A localized message describing that the upstream returned an invalid response
- `retryable: false`
- `errorClass: "UPSTREAM_INVALID_RESPONSE"`
- `retryCount: 0`

The error SHALL be passed to `sendRouteError(reply, error, request.log, "ai-chat", requestId)` so the response body is formatted by the existing `ai-chat` format builder, producing the legacy `{ error: { code, message, retryable, requestId, retryCount, errorClass } }` envelope.

#### Scenario: 502 response body matches legacy ai-chat error format

- **WHEN** the catch block constructs the `AiChatRouteError` and calls `sendRouteError`
- **THEN** the response status code SHALL be `502`
- **AND** the response content-type SHALL be `application/json; charset=utf-8`
- **AND** the response body SHALL be `{ error: { code: "UPSTREAM_INVALID_RESPONSE", message: "<localized message>", retryable: false, requestId: "<requestId>", retryCount: 0, errorClass: "UPSTREAM_INVALID_RESPONSE" } }`

### Requirement: A failed assistant message SHALL be persisted on parse failure

When the `JSON.parse` catch block fires, the handler SHALL persist a failed assistant message to the database before returning the error response. This mirrors the existing upstream-error path (lines 1082–1097) that persists a failed message when `upstream.statusCode >= 400`.

The persisted message SHALL have:
- `role: "assistant"`
- `content: ""` (empty — no assistant content was generated)
- `model: routedModel.stampedModel`
- `request_id: requestId`
- `status: "failed"`
- `input_tokens: null`, `output_tokens: null`, `total_tokens: null`

The handler SHALL also call `touchAiChatSession(sessionId, nowMillis())` to update the session's last activity timestamp.

#### Scenario: Failed assistant message persisted on parse failure

- **WHEN** `JSON.parse(upstream.body)` throws a `SyntaxError` on a 200 response
- **THEN** an assistant message with `status: "failed"` SHALL be inserted into the database
- **AND** the session's `updated_at` SHALL be touched
- **AND** the 502 error response SHALL be returned after persistence

#### Scenario: Persistence failure does not suppress the error response

- **WHEN** the `insertAiChatMessage` or `touchAiChatSession` call fails during the catch path
- **THEN** the failure SHALL be logged at `error` level
- **AND** the 502 error response SHALL still be returned (the persistence failure SHALL NOT cause a 500)

### Requirement: An audit event SHALL be emitted on parse failure

When the `JSON.parse` catch block fires, the handler SHALL emit the `ai_chat_fail` audit event via `writeAuditEvent`, mirroring the existing upstream-error path (lines 1098–1122). The audit event SHALL include:

- `actor: userId`
- `action: "send"`
- `requestId`
- `sessionId`
- `outcome: "failed"`
- `retryCount: 0`
- `errorClass: "UPSTREAM_INVALID_RESPONSE"`
- `latencyMs: nowMillis() - requestStartedAt`
- `streamInterrupted: false`

The handler SHALL also log a warning via `request.log.warn` with the same fields, mirroring the existing pattern.

#### Scenario: Audit event emitted on parse failure

- **WHEN** `JSON.parse(upstream.body)` throws a `SyntaxError` on a 200 response
- **THEN** a `writeAuditEvent` call SHALL be made with `outcome: "failed"` and `errorClass: "UPSTREAM_INVALID_RESPONSE"`
- **AND** a `request.log.warn` SHALL be emitted with event `ai_chat_fail`
- **AND** the 502 error response SHALL be returned after the audit event

### Requirement: No behavior change for normal operation

All changes SHALL be confined to the `SyntaxError` catch path. The following normal-operation behaviors SHALL remain unchanged:

#### Scenario: Normal non-streaming response with valid JSON

- **WHEN** the upstream returns HTTP 200 with a valid JSON chat completion body
- **THEN** the `JSON.parse` SHALL succeed
- **AND** choices extraction, usage recording, message persistence, audit event, and response SHALL proceed identically to the current behavior
- **AND** no additional latency or error SHALL be introduced

#### Scenario: Upstream error (statusCode >= 400) path unaffected

- **WHEN** the upstream returns HTTP 400+ (error status)
- **THEN** the existing `parseUpstreamError` path SHALL execute as before
- **AND** the `JSON.parse` guard SHALL NOT be reached (it is after the `statusCode >= 400` check)
