/**
 * Drizzle schema for the PostgreSQL dialect.
 *
 * Defines the same persisted tables as `sqlite-tables.ts` using
 * `drizzle-orm/pg-core`. Column names and constraints mirror the SQLite
 * schema; only the column types differ to use PostgreSQL-native types:
 *   - booleans → `boolean()` (SQLite used `integer({ mode: "boolean" })`)
 *   - JSON columns → `jsonb()` (SQLite used `text({ mode: "json" })`)
 *   - `workspace_usage_records.id` → `serial()` (SQLite used AUTOINCREMENT)
 *
 * On PostgreSQL these tables are created by the baseline migration 013
 * (`src/db/migrations/013-postgres-baseline.ts`); the table definitions here
 * exist for typed query building and to derive row types consistent with the
 * SQLite schema.
 */

import { pgTable, text, integer, bigint, boolean, jsonb, serial, real, primaryKey, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// ---------------------------------------------------------------------------
// schema_migrations
// ---------------------------------------------------------------------------

export const schemaMigrations = pgTable("schema_migrations", {
  version: integer("version").primaryKey(),
});

// ---------------------------------------------------------------------------
// models
// ---------------------------------------------------------------------------

export const models = pgTable("models", {
  name: text("name").primaryKey(),
  upstreamModel: text("upstream_model").notNull(),
  baseUrl: text("base_url").notNull(),
  apiKeyEnv: text("api_key_env").notNull(),
  ownedBy: text("owned_by").notNull().default("llm-gateway"),
  created: integer("created").notNull(),
  supportsTools: boolean("supports_tools").notNull().default(true),
  supportsStreaming: boolean("supports_streaming").notNull().default(true),
  // Legacy on SQLite; included for schema parity but unused.
  supportsImageInput: boolean("supports_image_input").notNull().default(false),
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
  capabilitiesJson: jsonb("capabilities_json"),
  maxInputTokens: integer("max_input_tokens"),
  upstreamSurface: text("upstream_surface").notNull().default("chat-completions"),
  updatedAt: integer("updated_at").notNull(),
});

// ---------------------------------------------------------------------------
// model_chains
// ---------------------------------------------------------------------------

export const modelChains = pgTable("model_chains", {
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
// chain_models
// ---------------------------------------------------------------------------

export const chainModels = pgTable(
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
// gateway_config — singleton (CHECK (id = 1))
// ---------------------------------------------------------------------------

export const gatewayConfig = pgTable(
  "gateway_config",
  {
    id: integer("id").primaryKey().default(1),
    defaultModel: text("default_model"),
    requestTimeoutMs: integer("request_timeout_ms").notNull().default(30000),
    maxRetries: integer("max_retries").notNull().default(0),
    maxBodySizeKb: integer("max_body_size_kb").notNull().default(1024),
    gatewayAuthTokenEnv: text("gateway_auth_token_env"),
    healthProbeEnabled: boolean("health_probe_enabled").notNull().default(false),
    corsOrigin: text("cors_origin"),
    copilotProxyEnabled: boolean("copilot_proxy_enabled").notNull().default(false),
    copilotProxyRequireTokenAuth: boolean("copilot_proxy_require_token_auth").notNull().default(true),
    copilotProxyTokenTtlSeconds: integer("copilot_proxy_token_ttl_seconds").notNull().default(86400),
    copilotProxyHeartbeatIntervalMs: integer("copilot_proxy_heartbeat_interval_ms").notNull().default(30000),
    copilotProxyHeartbeatTimeoutMs: integer("copilot_proxy_heartbeat_timeout_ms").notNull().default(10000),
    copilotProxyMaxInflightPerConnection: integer("copilot_proxy_max_inflight_per_connection").notNull().default(4),
    copilotProxyAllowedPrefixes: jsonb("copilot_proxy_allowed_prefixes").notNull().default(["copilot-"]),
    copilotProxyMaxPayloadBytes: integer("copilot_proxy_max_payload_bytes").notNull().default(1048576),
    workspaceEnabled: boolean("workspace_enabled").notNull().default(false),
    rateLimitRpm: integer("rate_limit_rpm").notNull().default(0),
    copilotImportEnabled: boolean("copilot_import_enabled").notNull().default(false),
    copilotImportModelFilter: jsonb("copilot_import_model_filter").notNull().default({}),
    circuitBreakerFailureThreshold: integer("circuit_breaker_failure_threshold").notNull().default(5),
    circuitBreakerCooldownMs: integer("circuit_breaker_cooldown_ms").notNull().default(30000),
    rateLimitMapMaxEntries: integer("rate_limit_map_max_entries").notNull().default(10000),
    healthProbeQuorum: text("health_probe_quorum").notNull().default("all"),
  },
  (table) => [check("gateway_config_singleton_ck", sql`${table.id} = 1`)],
);

// ---------------------------------------------------------------------------
// ai_chat_sessions
// ---------------------------------------------------------------------------

export const aiChatSessions = pgTable("ai_chat_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  model: text("model"),
  title: text("title"),
  archived: boolean("archived").notNull().default(false),
  archivedAt: bigint("archived_at", { mode: "number" }),
});

// ---------------------------------------------------------------------------
// ai_chat_messages
// ---------------------------------------------------------------------------

export const aiChatMessages = pgTable("ai_chat_messages", {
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
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// ai_chat_audit_events
// ---------------------------------------------------------------------------

export const aiChatAuditEvents = pgTable("ai_chat_audit_events", {
  id: text("id").primaryKey(),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  requestId: text("request_id").notNull(),
  sessionId: text("session_id").notNull(),
  outcome: text("outcome").notNull(),
  timestamp: bigint("timestamp", { mode: "number" }).notNull(),
  retryCount: integer("retry_count").notNull(),
  errorClass: text("error_class"),
  promptRedacted: boolean("prompt_redacted").notNull(),
  responseRedacted: boolean("response_redacted").notNull(),
});

// ---------------------------------------------------------------------------
// workspace_*
// ---------------------------------------------------------------------------

export const workspaces = pgTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  displayName: text("display_name").notNull(),
  ownerId: text("owner_id").notNull(),
  status: text("status").notNull(),
  tags: jsonb("tags").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const workspaceModelConfigs = pgTable("workspace_model_configs", {
  workspaceId: text("workspace_id").primaryKey(),
  allowedModels: jsonb("allowed_models").notNull(),
  aliases: jsonb("aliases").notNull(),
});

export const workspaceTokens = pgTable("workspace_tokens", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  tokenHash: text("token_hash").notNull(),
  name: text("name").notNull(),
  scopes: jsonb("scopes").notNull(),
  expiresAt: text("expires_at"),
  createdAt: text("created_at").notNull(),
  lastUsedAt: text("last_used_at"),
});

export const workspaceMembers = pgTable(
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

export const workspaceUsageRecords = pgTable("workspace_usage_records", {
  // SERIAL on PostgreSQL (AUTOINCREMENT on SQLite).
  id: serial("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  model: text("model").notNull(),
  route: text("route").notNull(),
  promptTokens: integer("prompt_tokens").notNull(),
  completionTokens: integer("completion_tokens").notNull(),
  totalTokens: integer("total_tokens").notNull(),
  estimatedCostUsd: real("estimated_cost_usd").notNull(),
  timestamp: text("timestamp").notNull(),
});
