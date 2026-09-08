import { sql } from "drizzle-orm";

import type { Migration } from "./index.js";

/**
 * Migration 009: add an `upstream_surface` column to `models`.
 *
 * Records which wire protocol an upstream model speaks natively. Today every
 * upstream speaks `/chat/completions` (the gateway's canonical surface / pivot),
 * so the column defaults to `'chat-completions'`. The request pipeline queries
 * this field to pick the right translators for a `(gateway surface, upstream
 * surface)` pair: when the gateway surface equals the model's upstream surface
 * (e.g. a `/v1/chat/completions` request to a Chat Completions upstream, or a
 * future `/responses` request to a Responses-native upstream), no translation is
 * needed and the request passes through.
 *
 * Non-null with a real default (mirrors the `unknown_field_mode` pattern, not
 * the nullable `max_input_tokens` pattern) because a model's upstream surface
 * is a real property, not an "unknown" sentinel. Enumerated in the YAML schema
 * so an invalid value fails at config load.
 */
export const migration009ModelUpstreamSurface: Migration = {
  version: 9,
  name: "model_upstream_surface",
  async up(db) {
    const raw = db as unknown as { run(query: ReturnType<typeof sql>): Promise<unknown> };

    await raw.run(sql`
      ALTER TABLE models ADD COLUMN upstream_surface TEXT NOT NULL DEFAULT 'chat-completions'
    `);
  },
};
