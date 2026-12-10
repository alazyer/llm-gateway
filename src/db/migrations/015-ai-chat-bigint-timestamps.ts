import { sql } from "drizzle-orm";
import type { Migration } from "./index.js";
import type { RawSqlClient } from "../raw-client.js";
import { getDialect } from "../dialect.js";

/**
 * Migration 015: Widen AI Chat millisecond timestamp columns to BIGINT on PostgreSQL.
 *
 * `ai_chat_sessions` (`created_at`, `updated_at`, `archived_at`),
 * `ai_chat_messages` (`created_at`), and `ai_chat_audit_events` (`timestamp`)
 * store epoch milliseconds (`Date.now()`, ~1.7e12), which exceed PostgreSQL's
 * 32-bit `INTEGER` limit (`2,147,483,647`). SQLite's `INTEGER` is already
 * 64-bit signed, so this migration is a no-op on SQLite.
 */
export const migration015AiChatBigintTimestamps: Migration = {
  version: 15,
  name: "ai_chat_bigint_timestamps",

  async up(client: RawSqlClient): Promise<void> {
    if (getDialect() !== "postgres") {
      return;
    }

    await client.run(sql`
      ALTER TABLE ai_chat_sessions
        ALTER COLUMN created_at TYPE BIGINT,
        ALTER COLUMN updated_at TYPE BIGINT,
        ALTER COLUMN archived_at TYPE BIGINT
    `);

    await client.run(sql`
      ALTER TABLE ai_chat_messages
        ALTER COLUMN created_at TYPE BIGINT
    `);

    await client.run(sql`
      ALTER TABLE ai_chat_audit_events
        ALTER COLUMN timestamp TYPE BIGINT
    `);
  },
};
