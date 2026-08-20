import { getDatabase } from "./index.js";

/**
 * Run a sequence of repository mutations inside a single transaction so a
 * failure rolls back all of them. The callback receives the shared connection.
 * Use this when two or more mutations must be atomic (e.g. archive + rename in
 * one PATCH, or clear-messages + touch-session). SQLite (`node:sqlite`) does
 * not support nested transactions, so this must not be nested.
 */
export function runInTransaction(work: (db: ReturnType<typeof getDatabase>) => void): void {
  const db = getDatabase();
  db.exec("BEGIN TRANSACTION");
  try {
    work(db);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback failure; the original error is the signal.
    }
    throw error;
  }
}

export interface AiChatSessionRow {
  id: string;
  user_id: string;
  created_at: number;
  updated_at: number;
  model: string | null;
  title: string | null;
  archived: number;
  archived_at: number | null;
}

export interface AiChatMessageRow {
  id: string;
  session_id: string;
  user_id: string;
  role: "user" | "assistant";
  content: string;
  model: string | null;
  request_id: string | null;
  status: "streaming" | "done" | "failed";
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  client_message_id: string | null;
  created_at: number;
}

export function getAiChatSessionById(sessionId: string): AiChatSessionRow | null {
  const db = getDatabase();
  const row = db.prepare("SELECT * FROM ai_chat_sessions WHERE id = ?").get(sessionId);
  return (row as AiChatSessionRow | undefined) ?? null;
}

export function insertAiChatSession(session: AiChatSessionRow): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO ai_chat_sessions (id, user_id, created_at, updated_at, model, title, archived, archived_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.user_id,
    session.created_at,
    session.updated_at,
    session.model,
    session.title,
    // New sessions are active by default. The column has a DEFAULT 0 too, but
    // binding an explicit value keeps direct DB writes (e.g. in tests) correct
    // even when callers constructed the row before the columns existed.
    session.archived ?? 0,
    session.archived_at ?? null,
  );
}

export function touchAiChatSession(sessionId: string, updatedAt: number): void {
  const db = getDatabase();
  db.prepare("UPDATE ai_chat_sessions SET updated_at = ? WHERE id = ?").run(updatedAt, sessionId);
}

/**
 * Update a session's selected model (mid-session switch). Does not touch
 * `updated_at` — a model switch is not a content change that should reorder
 * the session list.
 */
export function updateAiChatSessionModel(sessionId: string, model: string): void {
  const db = getDatabase();
  db.prepare("UPDATE ai_chat_sessions SET model = ? WHERE id = ?").run(model, sessionId);
}

/**
 * Rename a session's title and bump `updated_at` so a renamed session sorts to
 * the top of the recency-ordered session list.
 */
export function renameAiChatSession(sessionId: string, title: string, updatedAt: number): void {
  const db = getDatabase();
  db.prepare("UPDATE ai_chat_sessions SET title = ?, updated_at = ? WHERE id = ?").run(
    title,
    updatedAt,
    sessionId,
  );
}

/**
 * Set a session's archive state in a single `UPDATE`. `archived` is the 0/1
 * flag; `archivedAt` is the timestamp to record when archiving (now), or `null`
 * when unarchiving. `updatedAt` bumps so an archive state change reorders the
 * session to the top of the recency-ordered list. Idempotent: re-archiving an
 * already-archived session refreshes `archived_at` and `updated_at`.
 */
export function archiveAiChatSession(
  sessionId: string,
  archived: 0 | 1,
  archivedAt: number | null,
  updatedAt: number,
): void {
  const db = getDatabase();
  db.prepare(
    "UPDATE ai_chat_sessions SET archived = ?, archived_at = ?, updated_at = ? WHERE id = ?",
  ).run(archived, archivedAt, updatedAt, sessionId);
}

/**
 * Permanently delete a session row. Its messages cascade-remove via the
 * existing `ON DELETE CASCADE` foreign key (migration 002). The audit table is
 * not FK-cascaded, so audit history for the deleted session survives — this is
 * intentional. Returns the number of rows actually deleted (0 if the session
 * was already gone).
 */
export function deleteAiChatSession(sessionId: string): number {
  const db = getDatabase();
  const result = db.prepare("DELETE FROM ai_chat_sessions WHERE id = ?").run(sessionId);
  return Number(result.changes);
}

/**
 * Remove all messages from a session while preserving the session shell
 * (id, user_id, title, model, created_at). `touchAiChatSession` should be
 * called alongside this (in the same logical mutation) so the cleared session
 * reorders to the top of the recency-ordered list. Idempotent: clearing an
 * already-empty session removes zero rows.
 */
export function clearAiChatMessages(sessionId: string): void {
  const db = getDatabase();
  db.prepare("DELETE FROM ai_chat_messages WHERE session_id = ?").run(sessionId);
}

export function insertAiChatMessage(message: AiChatMessageRow): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO ai_chat_messages (
      id, session_id, user_id, role, content, model, request_id, status,
      input_tokens, output_tokens, total_tokens, client_message_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    message.id,
    message.session_id,
    message.user_id,
    message.role,
    message.content,
    message.model,
    message.request_id,
    message.status,
    message.input_tokens,
    message.output_tokens,
    message.total_tokens,
    message.client_message_id,
    message.created_at,
  );
}

export interface AiChatSessionCursor {
  updatedAt: number;
  id: string;
}

export interface AiChatMessageCursor {
  createdAt: number;
  id: string;
}

/**
 * Archive-filter scope for the session list.
 * - `active`  → only non-archived sessions (the default; backward-compatible).
 * - `archived`→ only archived sessions.
 * - `all`     → both, regardless of archive state.
 */
export type AiChatSessionArchiveScope = "active" | "archived" | "all";

export function listAiChatSessionsByUser(
  userId: string,
  limit: number,
  cursor?: AiChatSessionCursor,
  archiveScope: AiChatSessionArchiveScope = "active",
): AiChatSessionRow[] {
  const db = getDatabase();
  const archiveClause = archiveScope === "all" ? "" : `AND archived = ${archiveScope === "archived" ? 1 : 0}`;

  if (cursor) {
    return db.prepare(
      `SELECT * FROM ai_chat_sessions
       WHERE user_id = ?
         ${archiveClause}
         AND (updated_at < ? OR (updated_at = ? AND id < ?))
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`,
    ).all(userId, cursor.updatedAt, cursor.updatedAt, cursor.id, limit) as unknown as AiChatSessionRow[];
  }

  return db.prepare(
    `SELECT * FROM ai_chat_sessions
     WHERE user_id = ?
       ${archiveClause}
     ORDER BY updated_at DESC, id DESC
     LIMIT ?`,
  ).all(userId, limit) as unknown as AiChatSessionRow[];
}

export function listAiChatMessagesBySession(
  sessionId: string,
  userId: string,
  limit: number,
  cursor?: AiChatMessageCursor,
): AiChatMessageRow[] {
  const db = getDatabase();
  if (cursor) {
    return db.prepare(
      `SELECT * FROM ai_chat_messages
       WHERE session_id = ?
         AND user_id = ?
         AND (created_at > ? OR (created_at = ? AND id > ?))
       ORDER BY created_at ASC, id ASC
       LIMIT ?`,
    ).all(sessionId, userId, cursor.createdAt, cursor.createdAt, cursor.id, limit) as unknown as AiChatMessageRow[];
  }

  return db.prepare(
    `SELECT * FROM ai_chat_messages
     WHERE session_id = ?
       AND user_id = ?
     ORDER BY created_at ASC, id ASC
     LIMIT ?`,
  ).all(sessionId, userId, limit) as unknown as AiChatMessageRow[];
}
