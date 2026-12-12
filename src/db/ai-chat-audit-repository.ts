import { sql } from "drizzle-orm";

import { getRawSqlClient } from "./client.js";
import type { RawSqlClient } from "./raw-client.js";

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

export async function insertAiChatAuditEvent(row: AiChatAuditEventRow): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`
    INSERT INTO ai_chat_audit_events (
      id, actor, action, request_id, session_id, outcome, timestamp, retry_count, error_class,
      prompt_redacted, response_redacted
    ) VALUES (${row.id}, ${row.actor}, ${row.action}, ${row.request_id}, ${row.session_id}, ${row.outcome}, ${row.timestamp}, ${row.retry_count}, ${row.error_class}, ${row.prompt_redacted}, ${row.response_redacted})
  `);
}

/** Read a single audit-event row by id (raw SQL helper for tests/admin). */
export async function findAuditEventById(client: RawSqlClient, id: string): Promise<AiChatAuditEventRow | null> {
  const rows = await client.all<AiChatAuditEventRow>(sql`SELECT * FROM ai_chat_audit_events WHERE id = ${id}`);
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    timestamp: Number(row.timestamp),
  };
}
