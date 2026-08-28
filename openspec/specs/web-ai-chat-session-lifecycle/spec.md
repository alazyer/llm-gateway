# web-ai-chat-session-lifecycle Specification

## Purpose

Full lifecycle management for Web AI Chat sessions beyond create and rename: the owner of a session can archive (hide from the default list) and unarchive it, permanently delete it, and clear its message history while preserving the session shell. All lifecycle operations are authenticated, ownership-enforced, and audited; archived sessions are excluded from the default session list and are restorable via a query filter.

## Requirements

### Requirement: Session owners SHALL be able to archive and unarchive sessions

The owner of a session SHALL be able to archive a session (excluding it from the default session list) and unarchive it (restoring it to the default list). Archive and unarchive SHALL be authenticated, ownership-enforced, and audited. Archive state SHALL be persisted on the session row and exposed in the session summary.

#### Scenario: Owner archives a session
- **GIVEN** session `S` belongs to user `A` and is not archived
- **WHEN** user `A` sends `PATCH /api/ai-chat/sessions/S` with body `{ "archived": true }`
- **THEN** the backend SHALL set the session's `archived` flag to true
- **AND** SHALL record the archive timestamp in `archived_at`
- **AND** SHALL update the session's `updatedAt`
- **AND** SHALL return `200` with `{ sessionId, archived, archivedAt, updatedAt }`
- **AND** an `archive` audit event with `completed` outcome SHALL be recorded

#### Scenario: Owner unarchives a session
- **GIVEN** session `S` belongs to user `A` and is archived
- **WHEN** user `A` sends `PATCH /api/ai-chat/sessions/S` with body `{ "archived": false }`
- **THEN** the backend SHALL set the session's `archived` flag to false
- **AND** SHALL set `archived_at` to null
- **AND** SHALL update the session's `updatedAt`
- **AND** SHALL return `200` with `{ sessionId, archived: false, archivedAt: null, updatedAt }`
- **AND** an `unarchive` audit event with `completed` outcome SHALL be recorded

#### Scenario: Archive and rename in one request
- **GIVEN** session `S` belongs to user `A`
- **WHEN** user `A` sends `PATCH /api/ai-chat/sessions/S` with body `{ "title": "New Name", "archived": true }`
- **THEN** the backend SHALL apply both the title change and the archive state change
- **AND** SHALL return `200` reflecting the updated `title`, `archived`, `archivedAt`, and `updatedAt`
- **AND** an `archive` audit event SHALL be recorded
- **AND** a `rename` audit event SHALL be recorded

#### Scenario: Non-owner cannot archive or unarchive
- **GIVEN** session `S` belongs to user `A`
- **WHEN** user `B` sends `PATCH /api/ai-chat/sessions/S` with `{ "archived": true }`
- **THEN** the backend SHALL return `403 FORBIDDEN`
- **AND** the archive state SHALL NOT change
- **AND** an `archive` audit event with `denied` outcome SHALL be recorded

#### Scenario: Archiving a session that is missing
- **WHEN** a user sends `PATCH /api/ai-chat/sessions/S` with `{ "archived": true }` for a session `S` that does not exist
- **THEN** the backend SHALL return `404` with `VALIDATION_ERROR`
- **AND** no archive state SHALL change

#### Scenario: Archive of an already-archived session is idempotent
- **GIVEN** session `S` is already archived
- **WHEN** the owner sends `PATCH /api/ai-chat/sessions/S` with `{ "archived": true }`
- **THEN** the backend SHALL return `200` with `archived: true`
- **AND** SHALL refresh `archived_at` and `updatedAt`
- **AND** an `archive` audit event SHALL be recorded

### Requirement: Archived sessions SHALL be excluded from the default session list and restorable via a filter

The default `GET /api/ai-chat/sessions` list SHALL exclude archived sessions. The endpoint SHALL accept an `archived` query parameter to include archived sessions only, or all sessions regardless of archive state. The session summary SHALL carry the `archived` flag and the `archived_at` timestamp.

#### Scenario: Default list excludes archived sessions
- **GIVEN** user `A` has sessions `S1` (active) and `S2` (archived)
- **WHEN** user `A` requests `GET /api/ai-chat/sessions`
- **THEN** the response SHALL include `S1`
- **AND** SHALL NOT include `S2`
- **AND** each returned session SHALL include `archived: false` and `archivedAt: null`

#### Scenario: Filter to archived sessions only
- **GIVEN** user `A` has sessions `S1` (active) and `S2` (archived)
- **WHEN** user `A` requests `GET /api/ai-chat/sessions?archived=true`
- **THEN** the response SHALL include `S2`
- **AND** SHALL NOT include `S1`
- **AND** `S2` SHALL include `archived: true` and a non-null `archivedAt`

#### Scenario: List all sessions regardless of archive state
- **GIVEN** user `A` has sessions `S1` (active) and `S2` (archived)
- **WHEN** user `A` requests `GET /api/ai-chat/sessions?archived=all`
- **THEN** the response SHALL include both `S1` and `S2`
- **AND** each session SHALL report its true `archived` and `archivedAt` values

#### Scenario: Session summary carries archive fields
- **WHEN** the client requests `GET /api/ai-chat/sessions` with any archive filter
- **THEN** each session in the response SHALL include `archived` (boolean) and `archivedAt` (timestamp or null) fields
- **AND** sessions that predate the columns SHALL return `archived: false` and `archivedAt: null`

#### Scenario: Invalid archive filter is rejected
- **WHEN** a user requests `GET /api/ai-chat/sessions?archived=maybe`
- **THEN** the backend SHALL return `400 VALIDATION_ERROR`

### Requirement: Session owners SHALL be able to delete a session permanently

The owner of a session SHALL be able to permanently delete a session via `DELETE /api/ai-chat/sessions/:sessionId`. Deletion SHALL remove the session row and SHALL cascade-remove its messages via the existing foreign-key cascade. Deletion SHALL be authenticated, ownership-enforced, and audited. Deletion is irreversible.

#### Scenario: Owner deletes a session
- **GIVEN** session `S` belongs to user `A` and has messages
- **WHEN** user `A` sends `DELETE /api/ai-chat/sessions/S`
- **THEN** the backend SHALL remove the session row
- **AND** SHALL remove all messages belonging to `S` via cascade
- **AND** SHALL return `204` with no body
- **AND** a `delete` audit event with `completed` outcome SHALL be recorded
- **AND** `GET /api/ai-chat/sessions` SHALL subsequently NOT include `S`

#### Scenario: Non-owner cannot delete
- **GIVEN** session `S` belongs to user `A`
- **WHEN** user `B` sends `DELETE /api/ai-chat/sessions/S`
- **THEN** the backend SHALL return `403 FORBIDDEN`
- **AND** the session and its messages SHALL NOT be removed
- **AND** a `delete` audit event with `denied` outcome SHALL be recorded

#### Scenario: Delete of a missing session
- **WHEN** a user sends `DELETE /api/ai-chat/sessions/S` for a session `S` that does not exist
- **THEN** the backend SHALL return `404` with `VALIDATION_ERROR`
- **AND** no rows SHALL be removed

#### Scenario: Audit history survives deletion
- **GIVEN** session `S` has prior `send`/`rename`/`archive` audit events
- **WHEN** the owner deletes `S`
- **THEN** the `delete` audit event SHALL be recorded
- **AND** prior audit events for `S` SHALL remain in `ai_chat_audit_events` (the audit table is not cascade-removed with the session)

### Requirement: Session owners SHALL be able to clear a session's messages while keeping the session shell

The owner of a session SHALL be able to remove all messages from a session via `POST /api/ai-chat/sessions/:sessionId/clear` while preserving the session row (id, user_id, title, model, created_at). Clearing SHALL touch `updated_at` so the session reorders to the top of the list. Clearing SHALL be authenticated, ownership-enforced, and audited.

#### Scenario: Owner clears a session's messages
- **GIVEN** session `S` belongs to user `A` and has messages, with title `T` and model `M`
- **WHEN** user `A` sends `POST /api/ai-chat/sessions/S/clear`
- **THEN** the backend SHALL remove all messages belonging to `S`
- **AND** SHALL preserve the session row including its `title` (`T`) and `model` (`M`)
- **AND** SHALL update the session's `updatedAt`
- **AND** SHALL return `200` with `{ sessionId, updatedAt }`
- **AND** a `clear` audit event with `completed` outcome SHALL be recorded
- **AND** `GET /api/ai-chat/sessions/:sessionId/messages` SHALL subsequently return an empty list

#### Scenario: Clearing an already-empty session is idempotent
- **GIVEN** session `S` has no messages
- **WHEN** the owner sends `POST /api/ai-chat/sessions/S/clear`
- **THEN** the backend SHALL return `200` with `{ sessionId, updatedAt }`
- **AND** SHALL update the session's `updatedAt`
- **AND** a `clear` audit event SHALL be recorded

#### Scenario: Non-owner cannot clear
- **GIVEN** session `S` belongs to user `A`
- **WHEN** user `B` sends `POST /api/ai-chat/sessions/S/clear`
- **THEN** the backend SHALL return `403 FORBIDDEN`
- **AND** no messages SHALL be removed
- **AND** a `clear` audit event with `denied` outcome SHALL be recorded

#### Scenario: Clear of a missing session
- **WHEN** a user sends `POST /api/ai-chat/sessions/S/clear` for a session `S` that does not exist
- **THEN** the backend SHALL return `404` with `VALIDATION_ERROR`
- **AND** no rows SHALL be removed

### Requirement: Lifecycle operations SHALL be audited and ownership-enforced uniformly

All archive, unarchive, delete, and clear operations SHALL require an authenticated user, SHALL enforce session ownership, and SHALL record a structured audit event correlating the actor, action, session, and outcome.

#### Scenario: Unauthenticated lifecycle request is rejected
- **WHEN** a request to archive, delete, or clear a session is made without a valid `x-user-id`
- **THEN** the backend SHALL return `401 UNAUTHORIZED`
- **AND** no session or message state SHALL change
- **AND** an audit event with `denied` outcome and an anonymous actor SHALL be recorded

#### Scenario: Each lifecycle action records a distinct audit action
- **WHEN** an owner archives, unarchives, deletes, or clears a session
- **THEN** the audit event's `action` SHALL be `archive`, `unarchive`, `delete`, or `clear` respectively
- **AND** the audit event SHALL include `actor`, `sessionId`, `requestId`, `timestamp`, and `outcome`
- **AND** `prompt_redacted` and `response_redacted` SHALL remain `1`
