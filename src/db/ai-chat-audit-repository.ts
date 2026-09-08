import { sql } from "drizzle-orm";

import { getDatabase, type DrizzleDb } from "./client.js";

export interface AiChatAuditEventRow {
  id: string;
  actor: string;
  action: string;
  request_id: string;
  session_id: string;
  outcome: string;
  timestamp: number;
  retry_count: number;
  error_class: string | null;
  prompt_redacted: 0 | 1;
  response_redacted: 0 | 1;
}

/**
 * Structural view of the raw-SQL insert/run methods needed by this repository.
 * See `src/db/migrations/index.ts` for why the union requires a structural cast.
 */
interface RawSqlDb {
  run(query: ReturnType<typeof sql>): Promise<unknown>;
}

export async function insertAiChatAuditEvent(row: AiChatAuditEventRow): Promise<void> {
  const db = getDatabase();
  const raw = db as unknown as RawSqlDb;
  await raw.run(sql`
    INSERT INTO ai_chat_audit_events (
      id, actor, action, request_id, session_id, outcome, timestamp, retry_count, error_class,
      prompt_redacted, response_redacted
    ) VALUES (${row.id}, ${row.actor}, ${row.action}, ${row.request_id}, ${row.session_id}, ${row.outcome}, ${row.timestamp}, ${row.retry_count}, ${row.error_class}, ${row.prompt_redacted}, ${row.response_redacted})
  `);
}

/** Read a single audit-event row by id (raw SQL helper for tests/admin). */
export async function findAuditEventById(db: DrizzleDb, id: string): Promise<AiChatAuditEventRow | null> {
  const raw = db as unknown as {
    all(query: ReturnType<typeof sql>): Promise<AiChatAuditEventRow[]>;
  };
  const rows = await raw.all(sql`SELECT * FROM ai_chat_audit_events WHERE id = ${id}`);
  return rows[0] ?? null;
}
