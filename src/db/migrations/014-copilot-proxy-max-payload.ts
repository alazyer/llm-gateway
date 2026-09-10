import { sql } from "drizzle-orm";

import type { RawSqlClient } from "../raw-client.js";
import type { Migration } from "./index.js";

/**
 * Migration 014: add `copilot_proxy_max_payload_bytes` to `gateway_config`.
 *
 * Stores the per-frame WebSocket message size limit (in bytes) enforced by
 * the `@fastify/websocket` plugin's `maxPayload` option. Defaults to 1 MiB
 * (1,048,576 bytes) — ~100x the largest expected protocol frame — down from
 * the `ws` library default of 100 MiB.
 *
 * The column is additive (`ALTER TABLE ADD COLUMN ... NOT NULL DEFAULT`) so
 * existing rows pick up the default without a data migration. The baseline
 * migration 013 (Postgres) does not include this column, so the ALTER TABLE
 * must run on both dialects — do NOT short-circuit on `getDialect()`.
 */
export const migration014CopilotProxyMaxPayload: Migration = {
  version: 14,
  name: "copilot_proxy_max_payload",
  async up(client: RawSqlClient): Promise<void> {
    await client.run(sql`
      ALTER TABLE gateway_config
      ADD COLUMN copilot_proxy_max_payload_bytes
      INTEGER NOT NULL DEFAULT 1048576
    `);
  },
};
