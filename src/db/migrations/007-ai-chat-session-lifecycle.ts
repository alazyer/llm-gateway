import { sql } from "drizzle-orm";

import type { Migration } from "./index.js";

/**
 * Migration 007: Web AI Chat session lifecycle columns.
 *
 * Additive: adds `archived` (0/1 flag, default 0) and `archived_at`
 * (nullable timestamp) columns to `ai_chat_sessions` to support the
 * archive/unarchive lifecycle. Existing rows get `archived=0` /
 * `archived_at=NULL` and behave as active. Delete and clear reuse
 * existing structures (cascade FK + `DELETE FROM ai_chat_messages`), so
 * this migration introduces no DDL for them. No index changes — sessions
 * are already indexed on (user_id, updated_at DESC, id DESC).
 */
export const migration007AiChatSessionLifecycle: Migration = {
  version: 7,
  name: "ai_chat_session_lifecycle",
  async up(db) {
    const raw = db as unknown as { run(query: ReturnType<typeof sql>): Promise<unknown> };

    await raw.run(sql`
      ALTER TABLE ai_chat_sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0
    `);
    await raw.run(sql`
      ALTER TABLE ai_chat_sessions ADD COLUMN archived_at INTEGER
    `);
  },
};
