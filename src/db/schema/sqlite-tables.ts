/**
 * Drizzle schema for the SQLite dialect.
 *
 * Defines every persisted table using `drizzle-orm/sqlite-core`. Column names
 * mirror the on-disk schema produced by migrations 001–012 (snake_case DB
 * columns); the TypeScript property names are camelCase, which Drizzle maps via
 * the first constructor argument (e.g. `text("upstream_model")` ↔ `row.upstreamModel`).
 *
 * Booleans use `integer({ mode: "boolean" })` so `true`/`false` round-trip to
 * the existing INTEGER 0/1 on disk — an existing SQLite database at v12 is
 * unchanged. JSON columns use `text({ mode: "json" })` so structured values
 * serialize/deserialize automatically (replacing manual `JSON.stringify`/`JSON.parse`).
 *
 * These table definitions are the single source of truth for row types
 * (`$inferSelect` / `$inferInsert`), replacing the hand-written interfaces in
 * the former `src/db/types.ts`.
 */

import { sqliteTable, text, integer, real, primaryKey } from "drizzle-orm/sqlite-core";

// ---------------------------------------------------------------------------
// schema_migrations — tracks applied migration versions
// ---------------------------------------------------------------------------

export const schemaMigrations = sqliteTable("schema_migrations", {
  version: integer("version").primaryKey(),
});

// ---------------------------------------------------------------------------
// models — model catalog (migrations 001, 005, 006, 008, 009)
// ---------------------------------------------------------------------------

export const models = sqliteTable("models", {
  name: text("name").primaryKey(),
  upstreamModel: text("upstream_model").notNull(),
  baseUrl: text("base_url").notNull(),
  apiKeyEnv: text("api_key_env").notNull(),
  ownedBy: text("owned_by").notNull().default("llm-gateway"),
  created: integer("created").notNull(),
  supportsTools: integer("supports_tools", { mode: "boolean" }).notNull().default(true),
  supportsStreaming: integer("supports_streaming", { mode: "boolean" }).notNull().default(true),
  // Legacy column from migration 005; migration 006 replaced it with
  // input_modalities/output_modalities and left it in place (SQLite has no
  // DROP COLUMN at the targeted version). Kept for on-disk fidelity; not read.
  supportsImageInput: integer("supports_image_input", { mode: "boolean" }).notNull().default(false),
  inputModalities: text("input_modalities").notNull().default("text"),
  outputModalities: text("output_modalities").notNull().default("text"),
  unknownFieldMode: text("unknown_field_mode").notNull().default("warn"),
  unknownFieldWindowRequests: integer("unknown_field_window_requests").notNull().default(100),
  source: text("source"),
  sourcePrefix: text("source_prefix"),
  connectionId: text("connection_id"),
  status: text("status").notNull().default("active"),
  statusReason: text("status_reason"),
  statusChangedAt: integer("status_changed_at"),
  capabilitiesJson: text("capabilities_json", { mode: "json" }),
  // Maximum input context window in tokens, or null when unknown.
  maxInputTokens: integer("max_input_tokens"),
  upstreamSurface: text("upstream_surface").notNull().default("chat-completions"),
  updatedAt: integer("updated_at").notNull(),
});

// ---------------------------------------------------------------------------
// model_chains — chain definitions (migration 001)
// ---------------------------------------------------------------------------

export const modelChains = sqliteTable("model_chains", {
  name: text("name").primaryKey(),
  timeoutMs: integer("timeout_ms").notNull(),
  maxRetries: integer("max_retries").notNull(),
  chainTimeoutMs: integer("chain_timeout_ms"),
  status: text("status").notNull().default("active"),
  statusReason: text("status_reason"),
  statusChangedAt: integer("status_changed_at"),
  updatedAt: integer("updated_at").notNull(),
});

// ---------------------------------------------------------------------------
// chain_models — chain ↔ model junction (migration 001)
// ---------------------------------------------------------------------------

export const chainModels = sqliteTable(
  "chain_models",
  {
    chainName: text("chain_name").notNull(),
    position: integer("position").notNull(),
    modelName: text("model_name").notNull(),
    timeoutMs: integer("timeout_ms"),
    maxRetries: integer("max_retries"),
  },
  (table) => [
    primaryKey({ columns: [table.chainName, table.position] }),
  ],
);

// ---------------------------------------------------------------------------
// gateway_config — singleton settings row (migrations 001, 010, 011)
// ---------------------------------------------------------------------------

export const gatewayConfig = sqliteTable("gateway_config", {
  id: integer("id").primaryKey().default(1),
  defaultModel: text("default_model"),
  requestTimeoutMs: integer("request_timeout_ms").notNull().default(30000),
  maxRetries: integer("max_retries").notNull().default(0),
  maxBodySizeKb: integer("max_body_size_kb").notNull().default(1024),
  gatewayAuthTokenEnv: text("gateway_auth_token_env"),
  healthProbeEnabled: integer("health_probe_enabled", { mode: "boolean" }).notNull().default(false),
  corsOrigin: text("cors_origin"),
  copilotProxyEnabled: integer("copilot_proxy_enabled", { mode: "boolean" }).notNull().default(false),
  copilotProxyRequireTokenAuth: integer("copilot_proxy_require_token_auth", { mode: "boolean" }).notNull().default(true),
  copilotProxyTokenTtlSeconds: integer("copilot_proxy_token_ttl_seconds").notNull().default(86400),
  copilotProxyHeartbeatIntervalMs: integer("copilot_proxy_heartbeat_interval_ms").notNull().default(30000),
  copilotProxyHeartbeatTimeoutMs: integer("copilot_proxy_heartbeat_timeout_ms").notNull().default(10000),
  copilotProxyMaxInflightPerConnection: integer("copilot_proxy_max_inflight_per_connection").notNull().default(4),
  copilotProxyAllowedPrefixes: text("copilot_proxy_allowed_prefixes", { mode: "json" }).notNull().default(["copilot-"]),
  copilotProxyMaxPayloadBytes: integer("copilot_proxy_max_payload_bytes").notNull().default(1048576),
  workspaceEnabled: integer("workspace_enabled", { mode: "boolean" }).notNull().default(false),
  rateLimitRpm: integer("rate_limit_rpm").notNull().default(0),
  copilotImportEnabled: integer("copilot_import_enabled", { mode: "boolean" }).notNull().default(false),
  copilotImportModelFilter: text("copilot_import_model_filter", { mode: "json" }).notNull().default({}),
  circuitBreakerFailureThreshold: integer("circuit_breaker_failure_threshold").notNull().default(5),
  circuitBreakerCooldownMs: integer("circuit_breaker_cooldown_ms").notNull().default(30000),
  rateLimitMapMaxEntries: integer("rate_limit_map_max_entries").notNull().default(10000),
  healthProbeQuorum: text("health_probe_quorum").notNull().default("all"),
});

// ---------------------------------------------------------------------------
// ai_chat_sessions — web chat sessions (migrations 002, 004, 007)
// ---------------------------------------------------------------------------

export const aiChatSessions = sqliteTable("ai_chat_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  // Migration 004: optional selected model + human-readable title.
  model: text("model"),
  title: text("title"),
  // Migration 007: archive lifecycle.
  archived: integer("archived", { mode: "boolean" }).notNull().default(false),
  archivedAt: integer("archived_at"),
});

// ---------------------------------------------------------------------------
// ai_chat_messages — web chat messages (migration 002)
// ---------------------------------------------------------------------------

export const aiChatMessages = sqliteTable("ai_chat_messages", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  userId: text("user_id").notNull(),
  role: text("role").notNull(),
  content: text("content").notNull(),
  model: text("model"),
  requestId: text("request_id"),
  status: text("status").notNull().default("done"),
  inputTokens: integer("input_tokens"),
  outputTokens: integer("output_tokens"),
  totalTokens: integer("total_tokens"),
  clientMessageId: text("client_message_id"),
  createdAt: integer("created_at").notNull(),
});

// ---------------------------------------------------------------------------
// ai_chat_audit_events — lifecycle audit events (migration 003)
// ---------------------------------------------------------------------------

export const aiChatAuditEvents = sqliteTable("ai_chat_audit_events", {
  id: text("id").primaryKey(),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  requestId: text("request_id").notNull(),
  sessionId: text("session_id").notNull(),
  outcome: text("outcome").notNull(),
  timestamp: integer("timestamp").notNull(),
  retryCount: integer("retry_count").notNull(),
  errorClass: text("error_class"),
  promptRedacted: integer("prompt_redacted", { mode: "boolean" }).notNull(),
  responseRedacted: integer("response_redacted", { mode: "boolean" }).notNull(),
});

// ---------------------------------------------------------------------------
// workspace_* — workspace persistence (migration 012)
// ---------------------------------------------------------------------------

export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  displayName: text("display_name").notNull(),
  ownerId: text("owner_id").notNull(),
  status: text("status").notNull(),
  tags: text("tags", { mode: "json" }).notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const workspaceModelConfigs = sqliteTable("workspace_model_configs", {
  workspaceId: text("workspace_id").primaryKey(),
  allowedModels: text("allowed_models", { mode: "json" }).notNull(),
  aliases: text("aliases", { mode: "json" }).notNull(),
});

export const workspaceTokens = sqliteTable("workspace_tokens", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  tokenHash: text("token_hash").notNull(),
  name: text("name").notNull(),
  scopes: text("scopes", { mode: "json" }).notNull(),
  expiresAt: text("expires_at"),
  createdAt: text("created_at").notNull(),
  lastUsedAt: text("last_used_at"),
});

export const workspaceMembers = sqliteTable(
  "workspace_members",
  {
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    role: text("role").notNull(),
    addedAt: text("added_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
  ],
);

export const workspaceUsageRecords = sqliteTable("workspace_usage_records", {
  // AUTOINCREMENT on SQLite (migration 012); PostgreSQL uses a serial (see pg-tables.ts).
  id: integer("id").primaryKey({ autoIncrement: true }),
  workspaceId: text("workspace_id").notNull(),
  model: text("model").notNull(),
  route: text("route").notNull(),
  promptTokens: integer("prompt_tokens").notNull(),
  completionTokens: integer("completion_tokens").notNull(),
  totalTokens: integer("total_tokens").notNull(),
  estimatedCostUsd: real("estimated_cost_usd").notNull(),
  timestamp: text("timestamp").notNull(),
});
