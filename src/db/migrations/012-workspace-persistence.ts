import { sql } from "drizzle-orm";

import type { Migration } from "./index.js";

/**
 * Migration 012: create the workspace persistence tables.
 *
 * Five new tables back `DbWorkspaceStorage` (`src/workspace/storage.ts`), each
 * mirroring the in-memory entity shape from `src/workspace/entity.ts`:
 *
 * - `workspaces` — one row per workspace (soft-deleted via `status = "deleted"`).
 * - `workspace_model_configs` — 1:1 per workspace (allowed models + aliases).
 * - `workspace_tokens` — auth tokens, persisted as SHA-256 `token_hash` only;
 *   the raw token value is never stored. Unique index on `token_hash` backs
 *   `validateToken`.
 * - `workspace_members` — RBAC memberships keyed by `(workspace_id, user_id)`.
 * - `workspace_usage_records` — per-request usage/cost accounting, append-only.
 *
 * The migration is additive: it only `CREATE TABLE` / `CREATE INDEX` — no
 * `ALTER` or `DROP` against any pre-existing table. The migration runner
 * (`runMigrations`) wraps each migration in `BEGIN TRANSACTION`/`COMMIT`, so
 * this `up` function MUST NOT issue its own transaction (SQLite has no nested
 * transactions). The tables are created even when `workspace.enabled` is
 * `false` (migrations run unconditionally at startup).
 */
export const migration012WorkspacePersistence: Migration = {
  version: 12,
  name: "workspace_persistence",
  async up(db) {
    const raw = db as unknown as { run(query: ReturnType<typeof sql>): Promise<unknown> };

    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS workspaces (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        display_name TEXT NOT NULL,
        owner_id     TEXT NOT NULL,
        status       TEXT NOT NULL,
        tags         TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      )
    `);

    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS workspace_model_configs (
        workspace_id  TEXT PRIMARY KEY,
        allowed_models TEXT NOT NULL,
        aliases        TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
      )
    `);

    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS workspace_tokens (
        id            TEXT PRIMARY KEY,
        workspace_id  TEXT NOT NULL,
        token_hash    TEXT NOT NULL,
        name          TEXT NOT NULL,
        scopes        TEXT NOT NULL,
        expires_at    TEXT,
        created_at    TEXT NOT NULL,
        last_used_at  TEXT,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
      )
    `);

    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS workspace_members (
        workspace_id TEXT NOT NULL,
        user_id      TEXT NOT NULL,
        role         TEXT NOT NULL,
        added_at     TEXT NOT NULL,
        PRIMARY KEY (workspace_id, user_id),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
      )
    `);

    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS workspace_usage_records (
        id                  INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id        TEXT NOT NULL,
        model               TEXT NOT NULL,
        route               TEXT NOT NULL,
        prompt_tokens       INTEGER NOT NULL,
        completion_tokens   INTEGER NOT NULL,
        total_tokens        INTEGER NOT NULL,
        estimated_cost_usd  REAL NOT NULL,
        timestamp           TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
      )
    `);

    // Indexes backing the hot read paths.
    // Token validation looks up by SHA-256 hash — unique index enforces that
    // no two tokens share a hash and backs the O(log n) lookup.
    await raw.run(sql`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_tokens_token_hash
      ON workspace_tokens(token_hash)
    `);

    // Explicit index on the composite member key (the PRIMARY KEY already backs
    // these lookups, but the spec asks for an explicit index).
    await raw.run(sql`
      CREATE INDEX IF NOT EXISTS idx_workspace_members_ws_user
      ON workspace_members(workspace_id, user_id)
    `);

    // Usage aggregations filter by workspace_id over a timestamp range.
    await raw.run(sql`
      CREATE INDEX IF NOT EXISTS idx_workspace_usage_records_ws_ts
      ON workspace_usage_records(workspace_id, timestamp)
    `);
  },
};
