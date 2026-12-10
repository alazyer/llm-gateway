import { sql } from "drizzle-orm";

import { getRawSqlClient } from "./client.js";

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

function normalizeSessionRow(row: AiChatSessionRow): AiChatSessionRow {
  return {
    ...row,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    archived: Number(row.archived),
    archived_at:
      row.archived_at !== null && row.archived_at !== undefined
        ? Number(row.archived_at)
        : null,
  };
}

function normalizeMessageRow(row: AiChatMessageRow): AiChatMessageRow {
  return {
    ...row,
    created_at: Number(row.created_at),
  };
}

export async function getAiChatSessionById(sessionId: string): Promise<AiChatSessionRow | null> {
  const raw = getRawSqlClient();
  const row = (await raw.get(sql`SELECT * FROM ai_chat_sessions WHERE id = ${sessionId}`)) as
    | AiChatSessionRow
    | undefined;
  return row ? normalizeSessionRow(row) : null;
}

export async function insertAiChatSession(session: AiChatSessionRow): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`
    INSERT INTO ai_chat_sessions (id, user_id, created_at, updated_at, model, title, archived, archived_at)
    VALUES (${session.id}, ${session.user_id}, ${session.created_at}, ${session.updated_at}, ${session.model}, ${session.title}, ${session.archived ?? 0}, ${session.archived_at ?? null})
  `);
}

export async function touchAiChatSession(sessionId: string, updatedAt: number): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`UPDATE ai_chat_sessions SET updated_at = ${updatedAt} WHERE id = ${sessionId}`);
}

/**
 * Update a session's selected model (mid-session switch). Does not touch
 * `updated_at` — a model switch is not a content change that should reorder
 * the session list.
 */
export async function updateAiChatSessionModel(sessionId: string, model: string): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`UPDATE ai_chat_sessions SET model = ${model} WHERE id = ${sessionId}`);
}

/**
 * Rename a session's title and bump `updated_at` so a renamed session sorts to
 * the top of the recency-ordered session list.
 */
export async function renameAiChatSession(
  sessionId: string,
  title: string,
  updatedAt: number,
): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`UPDATE ai_chat_sessions SET title = ${title}, updated_at = ${updatedAt} WHERE id = ${sessionId}`);
}

/**
 * Set a session's archive state in a single `UPDATE`. `archived` is the 0/1
 * flag; `archivedAt` is the timestamp to record when archiving (now), or `null`
 * when unarchiving. `updatedAt` bumps so an archive state change reorders the
 * session to the top of the recency-ordered list. Idempotent: re-archiving an
 * already-archived session refreshes `archived_at` and `updated_at`.
 */
export async function archiveAiChatSession(
  sessionId: string,
  archived: 0 | 1,
  archivedAt: number | null,
  updatedAt: number,
): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`UPDATE ai_chat_sessions SET archived = ${archived}, archived_at = ${archivedAt}, updated_at = ${updatedAt} WHERE id = ${sessionId}`);
}

/**
 * Permanently delete a session row. Its messages cascade-remove via the
 * existing `ON DELETE CASCADE` foreign key (migration 002). The audit table is
 * not FK-cascaded, so audit history for the deleted session survives — this is
 * intentional. Returns the number of rows actually deleted (0 if the session
 * was already gone).
 */
export async function deleteAiChatSession(sessionId: string): Promise<number> {
  const raw = getRawSqlClient();
  const result = (await raw.run(sql`DELETE FROM ai_chat_sessions WHERE id = ${sessionId}`)) as { changes?: number } | undefined;
  return Number(result?.changes ?? 0);
}

/**
 * Remove all messages from a session while preserving the session shell
 * (id, user_id, title, model, created_at). `touchAiChatSession` should be
 * called alongside this (in the same logical mutation) so the cleared session
 * reorders to the top of the recency-ordered list. Idempotent: clearing an
 * already-empty session removes zero rows.
 */
export async function clearAiChatMessages(sessionId: string): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`DELETE FROM ai_chat_messages WHERE session_id = ${sessionId}`);
}

export async function insertAiChatMessage(message: AiChatMessageRow): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`
    INSERT INTO ai_chat_messages (
      id, session_id, user_id, role, content, model, request_id, status,
      input_tokens, output_tokens, total_tokens, client_message_id, created_at
    ) VALUES (${message.id}, ${message.session_id}, ${message.user_id}, ${message.role}, ${message.content}, ${message.model}, ${message.request_id}, ${message.status}, ${message.input_tokens}, ${message.output_tokens}, ${message.total_tokens}, ${message.client_message_id}, ${message.created_at})
  `);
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

export async function listAiChatSessionsByUser(
  userId: string,
  limit: number,
  cursor?: AiChatSessionCursor,
  archiveScope: AiChatSessionArchiveScope = "active",
): Promise<AiChatSessionRow[]> {
  const raw = getRawSqlClient();

  // `archiveClause` is derived from a fixed enum (not user input), so a plain
  // string splice is safe here. Embedded as a static SQL fragment.
  const archiveClause =
    archiveScope === "all" ? "" : `AND archived = ${archiveScope === "archived" ? 1 : 0}`;

  if (cursor) {
    const rows = await raw.all(sql`
      SELECT * FROM ai_chat_sessions
       WHERE user_id = ${userId}
         ${sql.raw(archiveClause)}
         AND (updated_at < ${cursor.updatedAt} OR (updated_at = ${cursor.updatedAt} AND id < ${cursor.id}))
       ORDER BY updated_at DESC, id DESC
       LIMIT ${limit}
    `);
    return (rows as unknown as AiChatSessionRow[]).map(normalizeSessionRow);
  }

  const rows = await raw.all(sql`
    SELECT * FROM ai_chat_sessions
     WHERE user_id = ${userId}
       ${sql.raw(archiveClause)}
     ORDER BY updated_at DESC, id DESC
     LIMIT ${limit}
  `);
  return (rows as unknown as AiChatSessionRow[]).map(normalizeSessionRow);
}

export async function listAiChatMessagesBySession(
  sessionId: string,
  userId: string,
  limit: number,
  cursor?: AiChatMessageCursor,
): Promise<AiChatMessageRow[]> {
  const raw = getRawSqlClient();

  if (cursor) {
    const rows = await raw.all(sql`
      SELECT * FROM ai_chat_messages
       WHERE session_id = ${sessionId}
         AND user_id = ${userId}
         AND (created_at > ${cursor.createdAt} OR (created_at = ${cursor.createdAt} AND id > ${cursor.id}))
       ORDER BY created_at ASC, id ASC
       LIMIT ${limit}
    `);
    return (rows as unknown as AiChatMessageRow[]).map(normalizeMessageRow);
  }

  const rows = await raw.all(sql`
    SELECT * FROM ai_chat_messages
     WHERE session_id = ${sessionId}
       AND user_id = ${userId}
     ORDER BY created_at ASC, id ASC
     LIMIT ${limit}
  `);
  return (rows as unknown as AiChatMessageRow[]).map(normalizeMessageRow);
}
