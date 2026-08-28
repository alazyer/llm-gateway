## 1. Persistence Layer

- [x] 1.1 Add migration `src/db/migrations/007-ai-chat-session-lifecycle.ts` that adds `archived INTEGER NOT NULL DEFAULT 0` and `archived_at INTEGER` (nullable) columns to `ai_chat_sessions` (additive `ALTER TABLE`); register it in `src/db/migrations/all.ts`.
- [x] 1.2 Extend `AiChatSessionRow` in `src/db/ai-chat-repository.ts` with `archived: number` (0/1) and `archived_at: number | null`.
- [x] 1.3 Update `insertAiChatSession` to persist `archived` (default `0`) and `archived_at` (default `null`) on the session row.
- [x] 1.4 Add `archiveAiChatSession(sessionId, archived, archivedAt, updatedAt)` that sets `archived`, `archived_at`, and `updated_at` in a single `UPDATE`.
- [x] 1.5 Add `deleteAiChatSession(sessionId)` that `DELETE`s the session row (messages cascade via the existing `ON DELETE CASCADE` FK).
- [x] 1.6 Add `clearAiChatMessages(sessionId)` that `DELETE FROM ai_chat_messages WHERE session_id = ?`; touch the session's `updated_at` via `touchAiChatSession` in the same transaction.
- [x] 1.7 Update `listAiChatSessionsByUser` to accept an archive-filter scope (`active` | `archived` | `all`) and add the corresponding `WHERE archived` predicate while preserving `ORDER BY updated_at DESC, id DESC` and the `(updated_at, id)` keyset cursor; confirm `SELECT *` returns the new columns.

## 2. Backend Routes — Archive / Unarchive

- [x] 2.1 Extend the `PATCH /api/ai-chat/sessions/:sessionId` body schema (rename → a session-fields schema) to accept optional `archived: z.boolean()` alongside optional `title`; require at least one of `title`/`archived` (else `400 VALIDATION_ERROR`).
- [x] 2.2 Enforce ownership via `ensureOwnedSession` (→ `404` if missing, `403 FORBIDDEN` if non-owner); require `x-user-id` (→ `401 UNAUTHORIZED` if absent).
- [x] 2.3 When `archived` is present: call `archiveAiChatSession` setting `archived`, `archived_at` (now or null on unarchive), and `updated_at`; when `title` is present: call `renameAiChatSession` as today. Apply both atomically when both are present.
- [x] 2.4 On success return `200 { sessionId, title, model, archived, archivedAt, updatedAt }`.
- [x] 2.5 Record an `archive` / `unarchive` audit event (`completed` on success, `denied` on 401/403) and a `rename` audit event when title also changes; extend the `AiChatAuditPayload.action` union and `writeAuditEvent` call sites.

## 3. Backend Routes — Delete

- [x] 3.1 Add `DELETE /api/ai-chat/sessions/:sessionId` route (no request body).
- [x] 3.2 Enforce ownership via `ensureOwnedSession` (→ `404` if missing, `403 FORBIDDEN` if non-owner); require `x-user-id` (→ `401 UNAUTHORIZED` if absent).
- [x] 3.3 On success call `deleteAiChatSession(sessionId)` (messages cascade) and return `204` with no body.
- [x] 3.4 Record a `delete` audit event (`completed` on success, `denied` on 401/403).

## 4. Backend Routes — Clear

- [x] 4.1 Add `POST /api/ai-chat/sessions/:sessionId/clear` route (no request body).
- [x] 4.2 Enforce ownership via `ensureOwnedSession` (→ `404` if missing, `403 FORBIDDEN` if non-owner); require `x-user-id` (→ `401 UNAUTHORIZED` if absent).
- [x] 4.3 On success call `clearAiChatMessages(sessionId)` + `touchAiChatSession(sessionId, now)` (single transaction) and return `200 { sessionId, updatedAt }`.
- [x] 4.4 Record a `clear` audit event (`completed` on success, `denied` on 401/403).

## 5. Backend Routes — Session List Filter & Summary

- [x] 5.1 Extend `paginationQuerySchema` (or add a sibling schema) to accept `archived: z.enum(["true","false","all"]).default("false")` and validate it (invalid value → `400 VALIDATION_ERROR`).
- [x] 5.2 Update the `GET /api/ai-chat/sessions` handler to pass the archive-filter scope to `listAiChatSessionsByUser`; confirm the limit+1 / keyset cursor logic is unchanged.
- [x] 5.3 Update the session list response to include `archived` (boolean) and `archivedAt` (number | null) per session, alongside the existing `sessionId`/`title`/`model`/`createdAt`/`updatedAt`.
- [x] 5.4 Confirm `GET /api/ai-chat/sessions/:sessionId/messages` returns an empty list after clear and `404` (via ownership) after delete — no route changes expected, only verification.

## 6. Backend Tests

- [x] 6.1 Archive: owner archives → `200`, `archived=true`, `archived_at` set, `updatedAt` advanced, `archive` audit recorded; unarchive reverses it; idempotent re-archive refreshes timestamps.
- [x] 6.2 Archive + rename in one PATCH → both applied atomically, both `archive` and `rename` audit events recorded.
- [x] 6.3 Delete: owner deletes → `204`, session gone from list, messages gone (cascade), `delete` audit recorded; prior audit events survive deletion.
- [x] 6.4 Clear: owner clears → `200`, messages empty, session shell (`title`/`model`/`id`) preserved, `updatedAt` advanced, `clear` audit recorded; idempotent re-clear.
- [x] 6.5 Ownership/auth: non-owner archive/delete/clear → `403` with no state change and `denied` audit; missing session → `404`; no `x-user-id` → `401`.
- [x] 6.6 List filter: default excludes archived; `?archived=true` returns only archived; `?archived=all` returns both; invalid value → `400`; summaries carry `archived`/`archivedAt`.
- [x] 6.7 Pagination: cursor stable within a fixed archive-filter scope; document the expected reorder-when-`updated_at`-crosses-boundary behaviour with a focused test.

## 7. Frontend — API Client (`useGatewayApi.ts`)

- [x] 7.1 Extend `AiChatSessionSummary` with `archived: boolean` and `archivedAt: number | null`.
- [x] 7.2 Add `archiveSession(options: { sessionId: string; archived: boolean; signal?: AbortSignal })` calling `PATCH /api/ai-chat/sessions/:sessionId` with `{ archived }`.
- [x] 7.3 Add `deleteSession(options: { sessionId: string; signal?: AbortSignal })` calling `DELETE /api/ai-chat/sessions/:sessionId` (expect `204`).
- [x] 7.4 Add `clearSession(options: { sessionId: string; signal?: AbortSignal })` calling `POST /api/ai-chat/sessions/:sessionId/clear`.
- [x] 7.5 Extend `listSessions` options with `archived?: "active" | "archived" | "all"` (default `"active"`), mapped to the `?archived=` query parameter.
- [x] 7.6 Confirm all four functions use `getAiChatHeaders()` (Bearer token + `x-user-id: llm-gateway`), matching the existing chat functions.

## 8. Frontend — Chat UI (`chat.vue`)

- [x] 8.1 Add a per-session action affordance (e.g. a hover-revealed kebab/menu button beside the existing rename pencil) exposing Archive/Unarchive, Clear messages, and Delete.
- [x] 8.2 Add confirmation for destructive actions: Delete requires explicit confirmation (modal or `confirm()`); Clear messages requires confirmation; Archive/Unarchive executes without confirmation.
- [x] 8.3 After Delete: remove the session from `sessions`, and if it was `activeSessionId`, clear active-session state (reset to the new-chat/empty view) so no stale messages render.
- [x] 8.4 After Clear: keep the session selected, clear `entries` (and reset `messagesCursor`), and reload the (now empty) message list; reflect the advanced `updatedAt`.
- [x] 8.5 After Archive/Unarchive: optimistically update `session.archived`/`archivedAt`, then `loadSessions(true)` so the session moves between the active and archived views.
- [x] 8.6 Add an archived-sessions view toggle (e.g. a control in the session-list header) that switches `listSessions({ archived })` between `"active"` and `"archived"`; the toggle reflects whether archived sessions exist.
- [x] 8.7 Render an archived indicator (e.g. icon/badge) on archived sessions in the `?archived=true` view so they are visually distinguishable from active sessions.

## 9. Frontend Tests

- [x] 9.1 Add tests for pure helpers if any filtering/view-toggle logic is extracted (e.g. partitioning sessions by archive state), mirroring the pagination-helper test pattern.
- [x] 9.2 Verify typecheck and build pass after the frontend changes.

## 10. Acceptance

- [x] 10.1 End-to-end: archive a session → it vanishes from the default list and appears in the archived view; unarchive → it returns to the active list; both reorder to the top.
- [x] 10.2 End-to-end: delete a session (with confirmation) → it is gone from all lists; if it was active, the active view resets to new-chat.
- [x] 10.3 End-to-end: clear a session's messages (with confirmation) → the session stays open with its title/model but an empty message timeline; `updatedAt` advances.
- [x] 10.4 End-to-end: a non-owner (synthetic user id) is refused on archive/delete/clear with `403` and no state change; audit records the `denied` outcome.
- [x] 10.5 End-to-end: lifecycle audit events (`archive`/`unarchive`/`delete`/`clear`) appear in `ai_chat_audit_events` with `prompt_redacted=1`/`response_redacted=1`.
