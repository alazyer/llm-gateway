import { sql } from "drizzle-orm";

import type { Migration } from "./index.js";

/**
 * Migration 008: add a nullable `max_input_tokens` column to `models`.
 *
 * Stores a model's maximum input context window (in tokens) when known, so the
 * reverse-import discovery endpoint can surface it to the VS Code extension
 * instead of every model silently falling back to the extension's hardcoded
 * 8192 default.
 *
 * The column is nullable (NULL default) on purpose: the spec promises max input
 * tokens "where available", and most models have no declared window. NULL means
 * "unknown" and the discovery response simply omits the field for such models.
 *
 * Surfaced through `GET /v1/copilot-import/models` as `max_input_tokens`.
 */
export const migration008ModelContextWindow: Migration = {
  version: 8,
  name: "model_context_window",
  async up(db) {
    const raw = db as unknown as { run(query: ReturnType<typeof sql>): Promise<unknown> };

    await raw.run(sql`
      ALTER TABLE models ADD COLUMN max_input_tokens INTEGER
    `);
  },
};
