# web-ai-chat-production Specification

## Purpose

Production Web AI Chat capability over the LLM Gateway: durable sessions, authenticated per-user access, stream and non-stream prompt execution through internal model routing, rate limiting with bounded retry, typed failure handling, persistent history with cursor-based pagination, and audit/observability signals. Supersedes the quick-validation-only chat flow.

## Requirements

### Requirement: Web AI Chat SHALL run as an authenticated production capability

All Web AI Chat routes and actions SHALL require authenticated access and SHALL enforce tenant/user ownership of sessions. Session ownership and audit guarantees SHALL extend to all lifecycle operations (archive, unarchive, delete, clear) on `/api/ai-chat/sessions/:sessionId`, not only message send and rename.

#### Scenario: Unauthorized chat request is rejected
- **WHEN** a request to `/api/ai-chat/*` is made without valid auth context
- **THEN** the system SHALL return `401 UNAUTHORIZED`
- **AND** no chat session/message persistence SHALL occur

#### Scenario: Cross-user session access is denied
- **GIVEN** session `S` belongs to user `A`
- **WHEN** user `B` requests session `S` (send, rename, archive, delete, or clear)
- **THEN** the system SHALL return `403 FORBIDDEN`
- **AND** an audit event with denied outcome SHALL be recorded

#### Scenario: Missing session resolves to 404
- **WHEN** an authenticated user references a session that does not exist in any mutating lifecycle route (archive, delete, clear, rename)
- **THEN** the system SHALL return `404` with `VALIDATION_ERROR`
- **AND** no state SHALL change

### Requirement: Web AI Chat SHALL support production prompt execution in stream and non-stream modes

Prompt submission SHALL route through internal LLM Gateway model routing and return either non-stream completion or SSE event stream per request mode. The message request SHALL accept an optional `model` field, and the routed model SHALL be resolved per request (not fixed at startup). The message request SHALL accept an optional `attachments` array of image parts, and when attachments are present the routed model SHALL receive a multimodal content array; image attachments SHALL be rejected when the routed model does not support image input.

#### Scenario: Non-stream prompt success
- **WHEN** an authenticated user submits a valid prompt with `stream=false`
- **THEN** response SHALL include `sessionId`, `messageId`, `assistantMessage`, `model`, `usage`, and `requestId`
- **AND** both user and assistant messages SHALL be persisted
- **AND** the assistant message SHALL record the model actually routed to

#### Scenario: Stream prompt success
- **WHEN** an authenticated user submits a valid prompt with `stream=true`
- **THEN** SSE events SHALL be emitted in order: `started`, `delta*`, `completed`
- **AND** final assistant message metadata SHALL be persisted on completion

#### Scenario: Message request accepts an optional model field
- **WHEN** an authenticated user submits a message with `model: M` in the request body
- **THEN** the backend SHALL resolve the routable model per the session/new-session precedence
- **AND** SHALL route to the resolved model
- **AND** the request SHALL NOT be rejected solely because a `model` field is present

#### Scenario: Multimodal message forwarded to an image-capable model
- **WHEN** an authenticated user submits a message with a non-empty `prompt` and an `attachments` array of valid image parts, and the routed model supports image input
- **THEN** the backend SHALL build a `content` array of one `{ type: "text" }` part and one `{ type: "image_url" }` part per attachment
- **AND** SHALL forward that multimodal content to the upstream model via the existing chat completions transport
- **AND** SHALL persist the user message with its image attachments

#### Scenario: Image attachments rejected for non-image model
- **WHEN** an authenticated user submits a message with an `attachments` array and the routed model does not support image input
- **THEN** the backend SHALL return `400 VALIDATION_ERROR`
- **AND** SHALL NOT call the upstream model
- **AND** SHALL NOT persist a user message or create/touch a session for the request (the capability check runs before any session or user-message insert)
- **AND** an audit event with a failed outcome SHALL be recorded

#### Scenario: Attachments ignored for text-only request
- **WHEN** an authenticated user submits a message with no `attachments` field
- **THEN** the backend SHALL build `content` as a plain text string (unchanged behavior)
- **AND** SHALL NOT alter the existing text-only request path

### Requirement: Web AI Chat SHALL enforce rate limiting and bounded retry

The system SHALL apply per-user rate limiting and SHALL retry only transient upstream/network failures within a bounded attempt count.

#### Scenario: User exceeds rate limit
- **WHEN** a user exceeds configured request quota
- **THEN** the system SHALL return typed error `RATE_LIMITED`
- **AND** response SHALL provide enough metadata for client cooldown behavior

#### Scenario: Transient upstream failure recovers via retry
- **WHEN** an upstream transient error occurs before retry limit
- **THEN** the system SHALL retry within configured bounds
- **AND** successful completion SHALL be returned if a retry succeeds
- **AND** retry count SHALL be emitted in telemetry

### Requirement: Web AI Chat SHALL persist session history with deterministic retrieval

The system SHALL persist chat sessions and messages and SHALL provide stable cursor-based history retrieval. The session list response SHALL include each session's `title`, `model`, `archived`, and `archivedAt`. The default session list SHALL exclude archived sessions; an `archived` query parameter (`false` | `true` | `all`, default `false`) SHALL control the archive filter scope. Cursor pagination SHALL remain stable within a single archive-filter scope.

#### Scenario: Session history restores after refresh
- **GIVEN** a session has prior messages
- **WHEN** user reloads and reopens the session
- **THEN** messages SHALL be returned in deterministic order
- **AND** prior conversation context SHALL be visible

#### Scenario: Cursor pagination is stable
- **GIVEN** history spans multiple pages
- **WHEN** client follows returned cursor for next page
- **THEN** results SHALL not skip or duplicate messages

#### Scenario: Session list includes title, model, and archive fields
- **WHEN** the client requests `GET /api/ai-chat/sessions`
- **THEN** each session in the response SHALL include `title`, `model`, `archived`, and `archivedAt` fields
- **AND** `title` and `model` SHALL be `null` for sessions that predate the columns
- **AND** `archived` SHALL be `false` and `archivedAt` SHALL be `null` for sessions that predate the columns

#### Scenario: Default session list excludes archived sessions
- **GIVEN** a user has both active and archived sessions
- **WHEN** the client requests `GET /api/ai-chat/sessions` without an `archived` query parameter
- **THEN** the response SHALL include only non-archived sessions

#### Scenario: Session list cursor is stable within an archive-filter scope
- **GIVEN** the client is paginating a session list for a fixed `archived` filter value
- **WHEN** a session in another filter scope is archived or unarchived concurrently
- **THEN** the active cursor pagination SHALL not skip or duplicate sessions in the current scope
- **AND** because archive/unarchive/clear touch `updated_at`, a session whose `updated_at` crosses the cursor boundary during pagination SHALL be treated as newly-recent (received on a prior or subsequent page) — this reordering is expected and documented

### Requirement: Web AI Chat SHALL provide typed failure classification and graceful degradation

The system SHALL classify failures into typed error categories and SHALL provide recoverable UX behavior for interruption and upstream failures.

#### Scenario: Gateway unavailable
- **WHEN** upstream model route is unavailable
- **THEN** the system SHALL return/emit `UPSTREAM_UNAVAILABLE`
- **AND** user SHALL receive actionable retry guidance

#### Scenario: Mid-stream interruption
- **WHEN** stream begins and is interrupted before completion
- **THEN** terminal stream event SHALL be `error` with `retryable` indicator
- **AND** partial assistant content SHALL remain visible where available

### Requirement: Web AI Chat SHALL emit audit and observability signals for production operations

All chat outcomes SHALL produce structured audit and telemetry data with request/session correlation.

#### Scenario: Success outcome logging
- **WHEN** a chat request completes successfully
- **THEN** audit log SHALL include actor, action, sessionId, requestId, timestamp, and outcome code

#### Scenario: Failure telemetry logging
- **WHEN** a chat request fails (timeout/unavailable/interruption/rate-limit)
- **THEN** telemetry SHALL include latency, error class, retry count, and stream interruption flag

### Requirement: Production flow SHALL replace quick-validation mode

The previous quick-validation-only flow SHALL be removed or redirected so only production chat flow remains active, including in the web client.

#### Scenario: Legacy validation entry path behavior
- **WHEN** user navigates to legacy quick-validation entry
- **THEN** navigation SHALL resolve to production chat capability
- **AND** no separate quick-validation operational mode SHALL remain

#### Scenario: Web client resolves legacy validation mode to production chat
- **WHEN** a user enters the web chat surface that previously ran quick-validation mode
- **THEN** the web client SHALL present the production chat experience backed by `/api/ai-chat/*`
- **AND** SHALL NOT expose a separate quick-validation operational mode or toggle

### Requirement: Web AI Chat SHALL persist and restore multimodal user message content

The system SHALL persist user messages that include image attachments such that the attachments are restored verbatim from history, without altering the persistence or retrieval of text-only messages.

#### Scenario: Multimodal user message round-trips through history
- **GIVEN** a user message was sent with text and image attachments and persisted
- **WHEN** the session history is read via `GET /api/ai-chat/sessions/:sessionId/messages`
- **THEN** the returned user message SHALL expose the original text and each image attachment's data URL
- **AND** the message SHALL be retrievable with the same cursor pagination as text-only messages

#### Scenario: Text-only messages remain unchanged
- **GIVEN** a user message was sent with text only (no attachments)
- **WHEN** the session history is read
- **THEN** the returned user message SHALL expose plain text content with no envelope or attachment structure
- **AND** SHALL be byte-for-byte equivalent to pre-change text-only behavior

#### Scenario: Attachment validation enforced server-side
- **WHEN** an authenticated user submits a message with an attachment whose MIME type is not an image type, or whose base64 size exceeds the per-image cap (~700 KB), or that includes more than one attachment
- **THEN** the backend SHALL return `400 VALIDATION_ERROR`
- **AND** SHALL NOT call the upstream model
