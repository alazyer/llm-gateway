## MODIFIED Requirements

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
