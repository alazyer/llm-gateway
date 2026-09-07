/**
 * Migration 013: PostgreSQL baseline schema.
 *
 * A fresh PostgreSQL database has none of the historical schema that an
 * existing SQLite database carries from migrations 001–012. This baseline
 * creates the full current schema on PostgreSQL so a fresh Postgres database
 * reaches schema parity with a v12 SQLite database.
 *
 * On SQLite this migration is a no-op (the tables already exist from
 * 001–012), so a single ordered migration registry applies identically across
 * dialects.
 *
 * DDL uses PostgreSQL-native types: `SERIAL` for the auto-incrementing
 * `workspace_usage_records.id` (SQLite migration 012 used `AUTOINCREMENT`),
 * native `BOOLEAN` for boolean columns, `JSONB` for JSON columns, and a
 * `CHECK (id = 1)` constraint on the `gateway_config` singleton. Foreign keys
 * with `ON DELETE CASCADE` are portable as-is.
 */

import { sql } from "drizzle-orm";

import { getDialect } from "../dialect.js";
import type { MigrationAsync } from "./index.js";

export const migration013PostgresBaseline: MigrationAsync = {
  version: 13,
  name: "postgres_baseline",
  async up(db) {
    // No-op on SQLite — the schema is already present from migrations 001–012.
    if (getDialect() !== "postgres") {
      return;
    }

    // The runner passes a transaction-scoped Drizzle handle. Reach the raw-SQL
    // surface the same way the async runner does (the union exposes dialect-
    // specific methods; cast to a minimal raw-SQL view).
    const raw = db as unknown as {
      run(query: ReturnType<typeof sql>): Promise<unknown>;
    };

    // schema_migrations
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY
      )
    `);

    // models
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS models (
        name                            TEXT    PRIMARY KEY,
        upstream_model                  TEXT    NOT NULL,
        base_url                        TEXT    NOT NULL,
        api_key_env                     TEXT    NOT NULL,
        owned_by                        TEXT    NOT NULL DEFAULT 'llm-gateway',
        created                         INTEGER NOT NULL,
        supports_tools                  BOOLEAN NOT NULL DEFAULT TRUE,
        supports_streaming              BOOLEAN NOT NULL DEFAULT TRUE,
        supports_image_input            BOOLEAN NOT NULL DEFAULT FALSE,
        input_modalities                TEXT    NOT NULL DEFAULT 'text',
        output_modalities               TEXT    NOT NULL DEFAULT 'text',
        unknown_field_mode              TEXT    NOT NULL DEFAULT 'warn',
        unknown_field_window_requests   INTEGER NOT NULL DEFAULT 100,
        source                          TEXT,
        source_prefix                   TEXT,
        connection_id                   TEXT,
        status                          TEXT    NOT NULL DEFAULT 'active',
        status_reason                   TEXT,
        status_changed_at               INTEGER,
        capabilities_json               JSONB,
        max_input_tokens                INTEGER,
        upstream_surface                TEXT    NOT NULL DEFAULT 'chat-completions',
        updated_at                      INTEGER NOT NULL
      )
    `);

    // model_chains
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS model_chains (
        name                TEXT    PRIMARY KEY,
        timeout_ms          INTEGER NOT NULL,
        max_retries         INTEGER NOT NULL,
        chain_timeout_ms    INTEGER,
        status              TEXT    NOT NULL DEFAULT 'active',
        status_reason       TEXT,
        status_changed_at   INTEGER,
        updated_at          INTEGER NOT NULL
      )
    `);

    // chain_models
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS chain_models (
        chain_name  TEXT    NOT NULL,
        position    INTEGER NOT NULL,
        model_name  TEXT    NOT NULL,
        timeout_ms  INTEGER,
        max_retries INTEGER,
        PRIMARY KEY (chain_name, position),
        FOREIGN KEY (chain_name) REFERENCES model_chains(name) ON DELETE CASCADE,
        FOREIGN KEY (model_name)  REFERENCES models(name)       ON DELETE CASCADE
      )
    `);

    // gateway_config (singleton)
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS gateway_config (
        id                                            INTEGER PRIMARY KEY DEFAULT 1,
        default_model                                 TEXT,
        request_timeout_ms                            INTEGER NOT NULL DEFAULT 30000,
        max_retries                                   INTEGER NOT NULL DEFAULT 0,
        max_body_size_kb                              INTEGER NOT NULL DEFAULT 1024,
        gateway_auth_token_env                        TEXT,
        health_probe_enabled                          BOOLEAN NOT NULL DEFAULT FALSE,
        cors_origin                                   TEXT,
        copilot_proxy_enabled                         BOOLEAN NOT NULL DEFAULT FALSE,
        copilot_proxy_require_token_auth              BOOLEAN NOT NULL DEFAULT TRUE,
        copilot_proxy_token_ttl_seconds               INTEGER NOT NULL DEFAULT 86400,
        copilot_proxy_heartbeat_interval_ms           INTEGER NOT NULL DEFAULT 30000,
        copilot_proxy_heartbeat_timeout_ms            INTEGER NOT NULL DEFAULT 10000,
        copilot_proxy_max_inflight_per_connection     INTEGER NOT NULL DEFAULT 4,
        copilot_proxy_allowed_prefixes                JSONB NOT NULL DEFAULT '["copilot-"]',
        workspace_enabled                             BOOLEAN NOT NULL DEFAULT FALSE,
        rate_limit_rpm                                INTEGER NOT NULL DEFAULT 0,
        copilot_import_enabled                        BOOLEAN NOT NULL DEFAULT FALSE,
        copilot_import_model_filter                   JSONB NOT NULL DEFAULT '{}',
        circuit_breaker_failure_threshold             INTEGER NOT NULL DEFAULT 5,
        circuit_breaker_cooldown_ms                   INTEGER NOT NULL DEFAULT 30000,
        rate_limit_map_max_entries                    INTEGER NOT NULL DEFAULT 10000,
        health_probe_quorum                           TEXT NOT NULL DEFAULT 'all',
        CHECK (id = 1)
      )
    `);

    // ai_chat_sessions
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS ai_chat_sessions (
        id            TEXT    PRIMARY KEY,
        user_id       TEXT    NOT NULL,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL,
        model         TEXT,
        title         TEXT,
        archived      BOOLEAN NOT NULL DEFAULT FALSE,
        archived_at   INTEGER
      )
    `);
    await raw.run(sql`
      CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_user_updated
      ON ai_chat_sessions(user_id, updated_at DESC, id DESC)
    `);

    // ai_chat_messages
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS ai_chat_messages (
        id                  TEXT    PRIMARY KEY,
        session_id          TEXT    NOT NULL,
        user_id             TEXT    NOT NULL,
        role                TEXT    NOT NULL,
        content             TEXT    NOT NULL,
        model               TEXT,
        request_id          TEXT,
        status              TEXT    NOT NULL DEFAULT 'done',
        input_tokens        INTEGER,
        output_tokens       INTEGER,
        total_tokens        INTEGER,
        client_message_id   TEXT,
        created_at          INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES ai_chat_sessions(id) ON DELETE CASCADE
      )
    `);
    await raw.run(sql`
      CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_session_created
      ON ai_chat_messages(session_id, created_at ASC, id ASC)
    `);

    // ai_chat_audit_events
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS ai_chat_audit_events (
        id                  TEXT    PRIMARY KEY,
        actor               TEXT    NOT NULL,
        action              TEXT    NOT NULL,
        request_id          TEXT    NOT NULL,
        session_id          TEXT    NOT NULL,
        outcome             TEXT    NOT NULL,
        timestamp           INTEGER NOT NULL,
        retry_count         INTEGER NOT NULL,
        error_class         TEXT,
        prompt_redacted     BOOLEAN NOT NULL,
        response_redacted   BOOLEAN NOT NULL
      )
    `);
    await raw.run(sql`
      CREATE INDEX IF NOT EXISTS idx_ai_chat_audit_events_session_timestamp
      ON ai_chat_audit_events(session_id, timestamp DESC, id DESC)
    `);

    // workspaces
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS workspaces (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        display_name TEXT NOT NULL,
        owner_id     TEXT NOT NULL,
        status       TEXT NOT NULL,
        tags         JSONB NOT NULL,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      )
    `);

    // workspace_model_configs
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS workspace_model_configs (
        workspace_id   TEXT PRIMARY KEY,
        allowed_models JSONB NOT NULL,
        aliases        JSONB NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
      )
    `);

    // workspace_tokens
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS workspace_tokens (
        id            TEXT PRIMARY KEY,
        workspace_id  TEXT NOT NULL,
        token_hash    TEXT NOT NULL,
        name          TEXT NOT NULL,
        scopes        JSONB NOT NULL,
        expires_at    TEXT,
        created_at    TEXT NOT NULL,
        last_used_at  TEXT,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
      )
    `);
    await raw.run(sql`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_tokens_token_hash
      ON workspace_tokens(token_hash)
    `);

    // workspace_members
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
      CREATE INDEX IF NOT EXISTS idx_workspace_members_ws_user
      ON workspace_members(workspace_id, user_id)
    `);

    // workspace_usage_records (SERIAL on Postgres)
    await raw.run(sql`
      CREATE TABLE IF NOT EXISTS workspace_usage_records (
        id                  SERIAL PRIMARY KEY,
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
    await raw.run(sql`
      CREATE INDEX IF NOT EXISTS idx_workspace_usage_records_ws_ts
      ON workspace_usage_records(workspace_id, timestamp)
    `);
  },
};
