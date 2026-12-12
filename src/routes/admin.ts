/**
 * Admin API routes for gateway lifecycle management.
 *
 * All endpoints require authentication by the app's admin guard.
 * These routes provide read/write status views and model/chain CRUD
 * operations that also trigger chain status recalculation.
 */

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import {
  getAllModels,
  getModelByName,
  updateModelStatus,
  updateModel,
  deleteModel,
  getModelsFiltered,
  getChainsReferencingModel,
  getAllChains,
  getChainByName,
  getChainModels,
  getChainModelsForChains,
  getGatewayConfig,
  updateGatewayConfig,
  insertModel,
  insertChain,
  updateChain,
  deleteChain,
  replaceChainModels,
  recalculateChainStatus,
  getChainsFiltered,
  getModelStatusesByNames,
} from "../db/repository.js";
import type { ModelRow, ModelChainRow, ChainModelRow, GatewayConfigRow } from "../db/types.js";
import { getDialect, type Dialect } from "../db/dialect.js";
import {
  type AppConfig,
  coerceInputModalities,
  coerceOutputModalities,
  parseInputModalities,
  parseOutputModalities,
} from "../config.js";
import { refreshRuntimeModels, refreshGatewaySettings, parseModelFilter, toStringArray } from "../runtime-config.js";
import { runInTransaction } from "../db/transactions.js";
import { formatZodError } from "./zod-error.js";

// ---------------------------------------------------------------------------
// Read-view row shapes
// ---------------------------------------------------------------------------
//
// Repository queries `SELECT *` and return the hand-written row interfaces from
// `src/db/types.ts` (snake_case column names, number-encoded booleans, JSON
// stored as TEXT strings). Those same interfaces are also the *write* shape
// passed to insert/update functions. These aliases name the read view so the
// mappers' intent is clear, but they are structurally identical to the write
// shapes — the mappers convert number→boolean and parse JSON strings on the
// way out to the web-facing response.

type ModelRead = ModelRow;
type ChainRead = ModelChainRow;
type ChainModelRead = ChainModelRow;
type GatewayConfigRead = GatewayConfigRow;

// ---------------------------------------------------------------------------
// Response shape types
// ---------------------------------------------------------------------------

interface AdminModelSummary {
  name: string;
  upstream_model: string;
  base_url: string;
  owned_by: string;
  status: string;
  status_reason: string | null;
  status_changed_at: number | null;
  supports_tools: boolean;
  supports_streaming: boolean;
  input_modalities: string[];
  output_modalities: string[];
}

interface AdminModelDetail extends AdminModelSummary {
  api_key_env: string;
  created: number;
  unknown_field_mode: string;
  unknown_field_window_requests: number;
  max_input_tokens: number | null;
  upstream_surface: string;
  source: string | null;
  source_prefix: string | null;
  connection_id: string | null;
  capabilities_json: string | null;
  updated_at: number;
}

interface AdminChainSummary {
  name: string;
  status: string;
  status_reason: string | null;
  status_changed_at: number | null;
  active_models: number;
  total_models: number;
  timeout_ms: number;
  max_retries: number;
  chain_timeout_ms: number | null;
}

interface AdminChainDetail extends AdminChainSummary {
  models: Array<{
    position: number;
    model_name: string;
    timeout_ms: number | null;
    max_retries: number | null;
    status: string;
  }>;
  updated_at: number;
}

interface AdminGatewayStatus {
  status: "ok";
  models: { total: number; active: number; inactive: number };
  chains: { total: number; active: number; degraded: number; inactive: number };
  default_model: string | null;
  uptime_seconds: number;
}

interface GatewayConfigInfo {
  id: number;
  default_model: string | null;
  request_timeout_ms: number;
  max_retries: number;
  max_body_size_kb: number;
  gateway_auth_token_env: string | null;
  health_probe_enabled: boolean;
  cors_origin: string | null;
  copilot_proxy_enabled: boolean;
  copilot_proxy_require_token_auth: boolean;
  copilot_proxy_token_ttl_seconds: number;
  copilot_proxy_heartbeat_interval_ms: number;
  copilot_proxy_heartbeat_timeout_ms: number;
  copilot_proxy_max_inflight_per_connection: number;
  copilot_proxy_allowed_prefixes: string[];
  copilot_proxy_max_payload_bytes: number;
  workspace_enabled: boolean;
  rate_limit_rpm: number;
  copilot_import_enabled: boolean;
  copilot_import_model_filter: { include?: string[]; exclude?: string[] };
}

interface AdminDatabaseInfo {
  type: Dialect;
  gateway_config: GatewayConfigInfo;
  model_count: number;
  chain_count: number;
  /**
   * Restart-required fields changed by this write. Always present: `[]` on
   * GET (no write occurred) and on a PATCH that changed no restart-required
   * fields. Stable across GET/PATCH so consumers can rely on the shape.
   */
  restart_required: string[];
}

// ---------------------------------------------------------------------------
// Request body schemas (Zod-validated — parity with admin-workspaces.ts)
// ---------------------------------------------------------------------------

const createModelSchema = z.object({
  name: z.string().trim().min(1),
  upstream_model: z.string().trim().min(1),
  base_url: z.string().trim().min(1),
  api_key_env: z.string().trim().min(1),
  owned_by: z.string().trim().min(1).optional(),
  supports_tools: z.boolean().optional(),
  supports_streaming: z.boolean().optional(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  unknown_field_mode: z.enum(["warn", "enforce"]).optional(),
  unknown_field_window_requests: z.number().int().positive().optional(),
  max_input_tokens: z.number().int().positive().nullable().optional(),
  upstream_surface: z.enum(["chat-completions", "responses", "anthropic-messages"]).optional(),
  source: z.string().optional(),
  source_prefix: z.string().nullable().optional(),
});

const updateModelSchema = z.object({
  upstream_model: z.string().trim().min(1).optional(),
  base_url: z.string().trim().min(1).optional(),
  api_key_env: z.string().trim().min(1).optional(),
  owned_by: z.string().trim().min(1).optional(),
  supports_tools: z.boolean().optional(),
  supports_streaming: z.boolean().optional(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  unknown_field_mode: z.enum(["warn", "enforce"]).optional(),
  unknown_field_window_requests: z.number().int().positive().optional(),
  max_input_tokens: z.number().int().positive().nullable().optional(),
  upstream_surface: z.enum(["chat-completions", "responses", "anthropic-messages"]).optional(),
  source: z.string().optional(),
  source_prefix: z.string().nullable().optional(),
  status: z.enum(["active", "inactive"]).optional(),
  status_reason: z.string().optional(),
});

const chainModelEntrySchema = z.object({
  model_name: z.string().trim().min(1),
  timeout_ms: z.number().int().positive().nullable().optional(),
  max_retries: z.number().int().nonnegative().nullable().optional(),
});

const createChainSchema = z.object({
  name: z.string().trim().min(1),
  timeout_ms: z.number().int().positive().optional(),
  max_retries: z.number().int().nonnegative().optional(),
  chain_timeout_ms: z.number().int().positive().nullable().optional(),
  models: z.array(chainModelEntrySchema).min(1),
});

const updateChainSchema = z.object({
  timeout_ms: z.number().int().positive().optional(),
  max_retries: z.number().int().nonnegative().optional(),
  chain_timeout_ms: z.number().int().positive().nullable().optional(),
  models: z.array(chainModelEntrySchema).min(1).optional(),
});

const patchGatewayConfigSchema = z.object({
  default_model: z.string().nullable().optional(),
  request_timeout_ms: z.number().int().positive().optional(),
  max_retries: z.number().int().nonnegative().optional(),
  max_body_size_kb: z.number().int().positive().optional(),
  gateway_auth_token_env: z.string().nullable().optional(),
  health_probe_enabled: z.boolean().optional(),
  cors_origin: z.union([z.string(), z.array(z.string())]).nullable().optional(),
  copilot_proxy_enabled: z.boolean().optional(),
  copilot_proxy_require_token_auth: z.boolean().optional(),
  copilot_proxy_token_ttl_seconds: z.number().int().positive().optional(),
  copilot_proxy_heartbeat_interval_ms: z.number().int().positive().optional(),
  copilot_proxy_heartbeat_timeout_ms: z.number().int().positive().optional(),
  copilot_proxy_max_inflight_per_connection: z.number().int().positive().optional(),
  copilot_proxy_allowed_prefixes: z.array(z.string()).optional(),
  copilot_proxy_max_payload_bytes: z.number().int().positive().optional(),
  workspace_enabled: z.boolean().optional(),
  rate_limit_rpm: z.number().int().nonnegative().optional(),
  copilot_import_enabled: z.boolean().optional(),
  copilot_import_model_filter: z
    .object({
      include: z.array(z.string()).optional(),
      exclude: z.array(z.string()).optional(),
    })
    .optional(),
  // Resilience / health columns (added by resilience-hardening). These are
  // PATCHable so operators can tune them at runtime; their reload-vs-restart
  // classification is handled by refreshGatewaySettings / restart_required.
  circuit_breaker_failure_threshold: z.number().int().positive().optional(),
  circuit_breaker_cooldown_ms: z.number().int().positive().optional(),
  rate_limit_map_max_entries: z.number().int().positive().optional(),
  health_probe_quorum: z.enum(["all", "majority"]).optional(),
});

/** Validate a request body, replying 400 on failure. Returns undefined on failure. */
function parseBody<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  schema: z.ZodType<T>,
): T | undefined {
  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    reply.code(400).send({
      error: {
        message: formatZodError(parsed.error),
        type: "invalid_request_error",
      },
    });
    return undefined;
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const START_TIME = Math.floor(Date.now() / 1000);

/**
 * `gateway_config` DB columns that are NOT hot-reloadable: their value is bound
 * into a Fastify hook closure, a constructor option, or a plugin/store instance
 * at `createApp` setup time and is not re-read per-request. A write that changes
 * one of these persists (it takes effect on the next restart) but does not alter
 * the live runtime — the handler surfaces such changes via `log.warn` and the
 * `restart_required` response array. Matches the `gateway-config-reload` spec's
 * restart-required classification (Decision 3).
 */
const RESTART_REQUIRED_FIELDS: ReadonlySet<string> = new Set([
  "max_body_size_kb",
  "cors_origin",
  "gateway_auth_token_env",
  "rate_limit_rpm",
  "rate_limit_map_max_entries",
  "copilot_proxy_enabled",
  "copilot_proxy_require_token_auth",
  "copilot_proxy_token_ttl_seconds",
  "copilot_proxy_heartbeat_interval_ms",
  "copilot_proxy_heartbeat_timeout_ms",
  "copilot_proxy_max_inflight_per_connection",
  "copilot_proxy_allowed_prefixes",
  "copilot_proxy_max_payload_bytes",
  "workspace_enabled",
  "copilot_import_enabled",
  "copilot_import_model_filter",
]);

/**
 * Circuit-breaker threshold/cooldown columns. These ARE reloadable (new breaker
 * entries use the refreshed value), so they never appear in `restart_required`;
 * the handler emits a separate `log.info` describing the new-entries-only
 * contract when either changes (Decision 7).
 */
const CIRCUIT_BREAKER_RELOADABLE_FIELDS: ReadonlySet<string> = new Set([
  "circuit_breaker_failure_threshold",
  "circuit_breaker_cooldown_ms",
]);

/**
 * Compare a freshly-written `partial` value (DB-stored form) against the live
 * in-memory config value (also normalized to DB-stored form by
 * {@link liveRestartRequiredValue}). Primitives use strict equality; objects
 * and arrays fall back to JSON serialization so a normalised `cors_origin` /
 * `copilot_proxy_allowed_prefixes` string compares correctly against its
 * serialised counterpart.
 */
function valuesDiffer(written: unknown, live: unknown): boolean {
  if (typeof written === "object" && written !== null) {
    return JSON.stringify(written) !== JSON.stringify(live);
  }
  return written !== live;
}

/**
 * The live in-memory config value for a restart-required field, normalized to a
 * form comparable with the DB-stored `partial` value. Returns `undefined` when
 * the field has no directly-comparable live config representation (the caller
 * treats that as "changed" — a restart-required field with no live mirror is, by
 * definition, not live).
 *
 * The diff is against the in-memory `config.<field>` (what the running gateway
 * is actually using), not the pre-UPDATE DB row — for restart-required fields
 * the in-memory value equals the bootstrap value until a restart (Q3).
 */
function liveRestartRequiredValue(field: string, config: AppConfig): unknown {
  switch (field) {
    case "max_body_size_kb":
      return config.maxBodySizeKb;
    case "cors_origin":
      // config stores a string | string[] | undefined; the DB stores a
      // serialised JSON string / raw string. Compare the serialised forms.
      return serialiseCorsOrigin(config.corsOrigin);
    case "gateway_auth_token_env":
      return config.gatewayAuthTokenEnv ?? null;
    case "rate_limit_rpm":
      return config.rateLimitRpm;
    case "rate_limit_map_max_entries":
      return config.rateLimitMapMaxEntries;
    case "copilot_proxy_enabled":
      return boolToInt(config.copilotProxy?.enabled ?? false);
    case "copilot_proxy_require_token_auth":
      return boolToInt(config.copilotProxy?.requireTokenAuth ?? false);
    case "copilot_proxy_token_ttl_seconds":
      return config.copilotProxy?.tokenTtlSeconds;
    case "copilot_proxy_heartbeat_interval_ms":
      return config.copilotProxy?.heartbeatIntervalMs;
    case "copilot_proxy_heartbeat_timeout_ms":
      return config.copilotProxy?.heartbeatTimeoutMs;
    case "copilot_proxy_max_inflight_per_connection":
      return config.copilotProxy?.maxInflightPerConnection;
    case "copilot_proxy_allowed_prefixes":
      return serialisePrefixes(config.copilotProxy?.allowedPrefixes ?? []);
    case "copilot_proxy_max_payload_bytes":
      return config.copilotProxy?.maxPayloadBytes;
    case "workspace_enabled":
      return boolToInt(config.workspace.enabled);
    case "copilot_import_enabled":
      return boolToInt(config.copilotImport?.enabled ?? false);
    case "copilot_import_model_filter":
      return serialiseModelFilter(config.copilotImport?.modelFilter ?? {});
    default:
      return undefined;
  }
}

function modelRowToSummary(row: ModelRead): AdminModelSummary {
  return {
    name: row.name,
    upstream_model: row.upstream_model,
    base_url: row.base_url,
    owned_by: row.owned_by,
    status: row.status,
    status_reason: row.status_reason,
    status_changed_at: row.status_changed_at,
    supports_tools: row.supports_tools === 1,
    supports_streaming: row.supports_streaming === 1,
    input_modalities: parseInputModalities(row.input_modalities),
    output_modalities: parseOutputModalities(row.output_modalities),
  };
}

function modelRowToDetail(row: ModelRead): AdminModelDetail {
  return {
    ...modelRowToSummary(row),
    api_key_env: row.api_key_env,
    created: row.created,
    unknown_field_mode: row.unknown_field_mode,
    unknown_field_window_requests: row.unknown_field_window_requests,
    max_input_tokens: row.max_input_tokens,
    upstream_surface: row.upstream_surface,
    source: row.source,
    source_prefix: row.source_prefix,
    connection_id: row.connection_id,
    capabilities_json: row.capabilities_json,
    updated_at: row.updated_at,
  };
}

function chainRowToSummary(row: ChainRead, activeModels: number, totalModels: number): AdminChainSummary {
  return {
    name: row.name,
    status: row.status,
    status_reason: row.status_reason,
    status_changed_at: row.status_changed_at,
    active_models: activeModels,
    total_models: totalModels,
    timeout_ms: row.timeout_ms,
    max_retries: row.max_retries,
    chain_timeout_ms: row.chain_timeout_ms,
  };
}

function chainRowToDetail(
  row: ChainRead,
  chainModels: ChainModelRead[],
  modelStatusByName: Map<string, string>,
): AdminChainDetail {
  let activeCount = 0;
  const modelEntries = chainModels.map((cm) => {
    const status = modelStatusByName.get(cm.model_name) ?? "unknown";
    if (status === "active") activeCount++;
    return {
      position: cm.position,
      model_name: cm.model_name,
      timeout_ms: cm.timeout_ms,
      max_retries: cm.max_retries,
      status,
    };
  });

  return {
    ...chainRowToSummary(row, activeCount, chainModels.length),
    models: modelEntries,
    updated_at: row.updated_at,
  };
}

/**
 * After a model status change, recalculate the status of all chains that
 * reference the affected model (REQ-CHAIN-007).
 */
async function recalculateAffectedChains(modelName: string): Promise<void> {
  const affectedChains = await getChainsReferencingModel(modelName);
  for (const chainName of affectedChains) {
    await recalculateChainStatus(chainName);
  }
}

/**
 * Parse query filters from the request query string.
 */
function parseListFilters(query: Record<string, string | undefined>): {
  status?: string;
  source?: string;
} {
  const filters: { status?: string; source?: string } = {};
  if (query.status) {
    filters.status = query.status;
  }
  if (query.source) {
    filters.source = query.source;
  }
  return filters;
}

/** Convert a boolean to its SQLite integer representation. */
function boolToInt(value: boolean): number {
  return value ? 1 : 0;
}

/** Serialise a string or string array for the `cors_origin` column. */
function serialiseCorsOrigin(origin: string | string[] | null | undefined): string | null {
  if (origin === undefined || origin === null) return null;
  if (Array.isArray(origin)) return JSON.stringify(origin);
  return origin;
}

/** Serialise the copilot-proxy allowed prefixes as a JSON string. */
function serialisePrefixes(prefixes: string[]): string {
  return JSON.stringify(prefixes);
}

/** Serialise the copilot-import model filter object as a JSON string. */
function serialiseModelFilter(filter: {
  include?: string[] | undefined;
  exclude?: string[] | undefined;
}): string {
  return JSON.stringify(filter);
}

/** Build the web-facing gateway_config info from a DB row (shared by GET + PATCH). */
function buildGatewayConfigInfo(row: GatewayConfigRead): GatewayConfigInfo {
  return {
    id: row.id,
    default_model: row.default_model,
    request_timeout_ms: row.request_timeout_ms,
    max_retries: row.max_retries,
    max_body_size_kb: row.max_body_size_kb,
    gateway_auth_token_env: row.gateway_auth_token_env,
    health_probe_enabled: row.health_probe_enabled === 1,
    cors_origin: row.cors_origin,
    copilot_proxy_enabled: row.copilot_proxy_enabled === 1,
    copilot_proxy_require_token_auth: row.copilot_proxy_require_token_auth === 1,
    copilot_proxy_token_ttl_seconds: row.copilot_proxy_token_ttl_seconds,
    copilot_proxy_heartbeat_interval_ms: row.copilot_proxy_heartbeat_interval_ms,
    copilot_proxy_heartbeat_timeout_ms: row.copilot_proxy_heartbeat_timeout_ms,
    copilot_proxy_max_inflight_per_connection: row.copilot_proxy_max_inflight_per_connection,
    copilot_proxy_allowed_prefixes: toStringArray(row.copilot_proxy_allowed_prefixes),
    copilot_proxy_max_payload_bytes: row.copilot_proxy_max_payload_bytes,
    workspace_enabled: row.workspace_enabled === 1,
    rate_limit_rpm: row.rate_limit_rpm,
    copilot_import_enabled: row.copilot_import_enabled === 1,
    copilot_import_model_filter: parseModelFilter(row.copilot_import_model_filter),
  };
}

// ---------------------------------------------------------------------------
// Route plugin
// ---------------------------------------------------------------------------

interface AdminRoutesOptions {
  /**
   * The shared, mutable in-memory AppConfig (the same reference held by the
   * responses and ai-chat route plugins). Admin write handlers call
   * {@link refreshRuntimeModels} on it after a successful DB mutation so that
   * `/v1/models` discovery and `resolveModel` routing reflect the edit without a
   * server restart.
   */
  config: AppConfig;
}

export const adminRoutes: FastifyPluginAsync<AdminRoutesOptions> = async (app, options) => {
  /**
   * Rebuild the shared config's models/chains and re-read the reloadable
   * gateway fields from the current DB state. Called after every successful
   * model, chain, or gateway-config write. Synchronous (no await between the
   * write and the refresh within a handler), so the in-place array replacement
   * is atomic from JS's single-threaded perspective.
   *
   * `refreshRuntimeModels` runs BEFORE `refreshGatewaySettings` so the
   * model-derived `config.upstreamBaseUrl` is current before the scalar
   * `default_model` is written (Q2). Both reads are idempotent — a model write
   * re-reading `gateway_config` and a config write rebuilding the model/chain
   * arrays are no-ops in effect (Decision 6).
   */
  const refresh = async (): Promise<void> => {
    await refreshRuntimeModels(options.config, process.env);
    await refreshGatewaySettings(options.config, process.env);
  };

  // =======================================================================
  // Models
  // =======================================================================

  // GET /admin/models — list models with optional ?status=&source= filters
  app.get("/admin/models", async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    const filters = parseListFilters(query);
    const models = (await getModelsFiltered(filters)) as ModelRead[];
    const summaries = models.map(modelRowToSummary);
    return reply.send({ models: summaries });
  });

  // GET /admin/models/:name — single model detail
  app.get("/admin/models/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    const model = (await getModelByName(name)) as ModelRead | null;

    if (!model) {
      return reply.code(404).send({
        error: {
          message: `Model '${name}' not found.`,
          type: "not_found_error",
        },
      });
    }

    return reply.send({ model: modelRowToDetail(model) });
  });

  // POST /admin/models — create a new model
  app.post("/admin/models", async (request, reply) => {
    const body = parseBody(request, reply, createModelSchema);
    if (!body) {
      return reply;
    }

    const existing = await getModelByName(body.name);
    if (existing) {
      return reply.code(409).send({
        error: {
          message: `Model '${body.name}' already exists.`,
          type: "conflict_error",
        },
      });
    }

    const collidingChain =
      (await getChainByName(body.name)) ??
      (body.name.startsWith("chain-") ? await getChainByName(body.name.slice("chain-".length)) : null);
    if (collidingChain) {
      return reply.code(409).send({
        error: {
          message: `Model '${body.name}' conflicts with existing chain '${collidingChain.name}'.`,
          type: "conflict_error",
        },
      });
    }

    const now = Math.floor(Date.now() / 1000);
    const row: ModelRow = {
      name: body.name,
      upstream_model: body.upstream_model,
      base_url: body.base_url,
      api_key_env: body.api_key_env,
      owned_by: body.owned_by ?? "llm-gateway",
      created: now,
      supports_tools: boolToInt(body.supports_tools ?? true),
      supports_streaming: boolToInt(body.supports_streaming ?? true),
      input_modalities: coerceInputModalities(body.input_modalities ?? null) ?? "text",
      output_modalities: coerceOutputModalities(body.output_modalities ?? null) ?? "text",
      unknown_field_mode: body.unknown_field_mode ?? "warn",
      unknown_field_window_requests: body.unknown_field_window_requests ?? 100,
      max_input_tokens: body.max_input_tokens ?? null,
      upstream_surface: body.upstream_surface ?? "chat-completions",
      source: body.source ?? "static",
      source_prefix: body.source_prefix ?? null,
      connection_id: null,
      status: "active",
      status_reason: "Created via admin API",
      status_changed_at: now,
      capabilities_json: null,
      updated_at: now,
    };

    await insertModel(row);
    await refresh();
    const created = (await getModelByName(body.name)) as ModelRead;
    return reply.code(201).send({ model: modelRowToDetail(created) });
  });

  // PUT /admin/models/:name — update model config
  app.put("/admin/models/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    const body = parseBody(request, reply, updateModelSchema);
    if (!body) {
      return reply;
    }

    const existing = (await getModelByName(name)) as ModelRead | null;
    if (!existing) {
      return reply.code(404).send({
        error: {
          message: `Model '${name}' not found.`,
          type: "not_found_error",
        },
      });
    }

    const partial: Partial<Omit<ModelRow, "name">> = {};

    if (body.upstream_model !== undefined) partial.upstream_model = body.upstream_model;
    if (body.base_url !== undefined) partial.base_url = body.base_url;
    if (body.api_key_env !== undefined) partial.api_key_env = body.api_key_env;
    if (body.owned_by !== undefined) partial.owned_by = body.owned_by;
    if (body.supports_tools !== undefined) partial.supports_tools = boolToInt(body.supports_tools);
    if (body.supports_streaming !== undefined) partial.supports_streaming = boolToInt(body.supports_streaming);
    if (body.input_modalities !== undefined) partial.input_modalities = coerceInputModalities(body.input_modalities) ?? "text";
    if (body.output_modalities !== undefined) partial.output_modalities = coerceOutputModalities(body.output_modalities) ?? "text";
    if (body.unknown_field_mode !== undefined) partial.unknown_field_mode = body.unknown_field_mode;
    if (body.unknown_field_window_requests !== undefined) partial.unknown_field_window_requests = body.unknown_field_window_requests;
    if (body.max_input_tokens !== undefined) partial.max_input_tokens = body.max_input_tokens;
    if (body.upstream_surface !== undefined) partial.upstream_surface = body.upstream_surface;
    if (body.source !== undefined) partial.source = body.source;
    if (body.source_prefix !== undefined) partial.source_prefix = body.source_prefix ?? null;

    // Status changes via PUT also trigger chain recalculation.
    let statusChanged = false;
    if (body.status !== undefined && body.status !== existing.status) {
      partial.status = body.status;
      partial.status_reason = body.status_reason ?? `${body.status === "active" ? "Activated" : "Deactivated"} via admin API`;
      partial.status_changed_at = Math.floor(Date.now() / 1000);
      statusChanged = true;
    } else if (body.status_reason !== undefined) {
      partial.status_reason = body.status_reason;
    }

    if (Object.keys(partial).length === 0) {
      return reply.code(400).send({
        error: {
          message: "No fields provided to update.",
          type: "invalid_request_error",
        },
      });
    }

    await updateModel(name, partial);

    if (statusChanged) {
      await recalculateAffectedChains(name);
    }
    await refresh();
    const updated = (await getModelByName(name)) as ModelRead;
    return reply.send({ model: modelRowToDetail(updated) });
  });

  // DELETE /admin/models/:name — delete model
  app.delete("/admin/models/:name", async (request, reply) => {
    const { name } = request.params as { name: string };

    const existing = await getModelByName(name);
    if (!existing) {
      return reply.code(404).send({
        error: {
          message: `Model '${name}' not found.`,
          type: "not_found_error",
        },
      });
    }

    // Find affected chains before deleting (CASCADE removes chain_models refs).
    const affectedChains = await getChainsReferencingModel(name);

    await deleteModel(name);

    // Recalculate affected chain statuses (some may now be inactive/empty).
    for (const chainName of affectedChains) {
      const chain = await getChainByName(chainName);
      if (chain) {
        await recalculateChainStatus(chainName);
      }
      // If the chain no longer exists (shouldn't happen, but defensive), skip.
    }
    await refresh();
    return reply.code(200).send({
      message: `Model '${name}' deleted successfully.`,
      affected_chains: affectedChains,
    });
  });

  // POST /admin/models/:name/activate — activate model
  app.post("/admin/models/:name/activate", async (request, reply) => {
    const { name } = request.params as { name: string };
    const model = (await getModelByName(name)) as ModelRead | null;

    if (!model) {
      return reply.code(404).send({
        error: {
          message: `Model '${name}' not found.`,
          type: "not_found_error",
        },
      });
    }

    if (model.status === "active") {
      return reply.send({
        model: modelRowToSummary(model),
        message: `Model '${name}' is already active.`,
      });
    }

    await updateModelStatus(name, "active", "Activated via admin API");
    await recalculateAffectedChains(name);
    await refresh();
    const updated = (await getModelByName(name)) as ModelRead;
    return reply.send({
      model: modelRowToSummary(updated),
      message: `Model '${name}' activated successfully.`,
    });
  });

  // POST /admin/models/:name/deactivate — deactivate model
  app.post("/admin/models/:name/deactivate", async (request, reply) => {
    const { name } = request.params as { name: string };
    const model = (await getModelByName(name)) as ModelRead | null;

    if (!model) {
      return reply.code(404).send({
        error: {
          message: `Model '${name}' not found.`,
          type: "not_found_error",
        },
      });
    }

    if (model.status === "inactive") {
      return reply.send({
        model: modelRowToSummary(model),
        message: `Model '${name}' is already inactive.`,
      });
    }

    await updateModelStatus(name, "inactive", "Deactivated via admin API");
    await recalculateAffectedChains(name);
    await refresh();
    const updated = (await getModelByName(name)) as ModelRead;
    return reply.send({
      model: modelRowToSummary(updated),
      message: `Model '${name}' deactivated successfully.`,
    });
  });

  // =======================================================================
  // Chains
  // =======================================================================

  // GET /admin/chains — list chains with optional ?status=&source= filters
  app.get("/admin/chains", async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    const filters = parseListFilters(query);
    const chains = (await getChainsFiltered(filters)) as ChainRead[];

    // Batch-fetch all chain-model associations in a single query instead of
    // one query per chain (N+1). Group the flat result by `chain_name` in
    // memory; the SQL already orders rows by `chain_name, position`, so each
    // group preserves the per-chain `position` ordering.
    const chainNames = chains.map((c) => c.name);
    const allChainModels = await getChainModelsForChains(chainNames);
    const chainModelsByName = new Map<string, ChainModelRead[]>();
    for (const cm of allChainModels as ChainModelRead[]) {
      const group = chainModelsByName.get(cm.chain_name);
      if (group) {
        group.push(cm);
      } else {
        chainModelsByName.set(cm.chain_name, [cm]);
      }
    }
    const chainsWithModels = chains.map((chain) => ({
      chain,
      chainModels: chainModelsByName.get(chain.name) ?? [],
    }));

    const allModelNames = chainsWithModels.flatMap(({ chainModels }) =>
      chainModels.map((cm) => cm.model_name),
    );

    const statusMap = await getModelStatusesByNames(allModelNames);

    const summaries = chainsWithModels.map(({ chain, chainModels }) => {
      const activeCount = chainModels.filter(
        (cm) => statusMap.get(cm.model_name) === "active",
      ).length;
      return chainRowToSummary(chain, activeCount, chainModels.length);
    });

    return reply.send({ chains: summaries });
  });

  // GET /admin/chains/:name — single chain detail
  app.get("/admin/chains/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    const chain = (await getChainByName(name)) as ChainRead | null;

    if (!chain) {
      return reply.code(404).send({
        error: {
          message: `Chain '${name}' not found.`,
          type: "not_found_error",
        },
      });
    }

    const chainModels = (await getChainModels(name)) as ChainModelRead[];
    const modelNames = chainModels.map((cm) => cm.model_name);
    const modelStatusByName = await getModelStatusesByNames(modelNames);

    return reply.send({ chain: chainRowToDetail(chain, chainModels, modelStatusByName) });
  });

  // POST /admin/chains — create a new chain
  app.post("/admin/chains", async (request, reply) => {
    const body = parseBody(request, reply, createChainSchema);
    if (!body) {
      return reply;
    }

    // Validate that no chain nesting is attempted and all referenced models exist
    for (const m of body.models) {
      if (m.model_name.startsWith("chain-")) {
        return reply.code(400).send({
          error: {
            message: `Chain nesting is not supported: model reference '${m.model_name}' in chain '${body.name}'.`,
            type: "invalid_request_error",
          },
        });
      }
    }

    const requestedNames = body.models.map((m) => m.model_name);
    const modelStatusMap = await getModelStatusesByNames(requestedNames);
    for (const m of body.models) {
      if (!modelStatusMap.has(m.model_name)) {
        return reply.code(400).send({
          error: {
            message: `Model '${m.model_name}' not found. Cannot add non-existent model to chain.`,
            type: "invalid_request_error",
          },
        });
      }
    }

    const existing = await getChainByName(body.name);
    if (existing) {
      return reply.code(409).send({
        error: {
          message: `Chain '${body.name}' already exists.`,
          type: "conflict_error",
        },
      });
    }

    const collidingModel =
      (await getModelByName(body.name)) ??
      (await getModelByName(`chain-${body.name}`));
    if (collidingModel) {
      return reply.code(409).send({
        error: {
          message: `Chain '${body.name}' conflicts with existing model '${collidingModel.name}'.`,
          type: "conflict_error",
        },
      });
    }

    const now = Math.floor(Date.now() / 1000);
    const chainRow: ModelChainRow = {
      name: body.name,
      timeout_ms: body.timeout_ms ?? 30000,
      max_retries: body.max_retries ?? 0,
      chain_timeout_ms: body.chain_timeout_ms ?? null,
      status: "active",
      status_reason: "Created via admin API",
      status_changed_at: now,
      updated_at: now,
    };

    const chainModelRows: ChainModelRow[] = body.models.map((m, index) => ({
      chain_name: body.name,
      position: index,
      model_name: m.model_name,
      timeout_ms: m.timeout_ms ?? null,
      max_retries: m.max_retries ?? null,
    }));

    await runInTransaction(async () => {
      await insertChain(chainRow, chainModelRows);
    });

    // Recalculate the chain status based on model statuses
    await recalculateChainStatus(body.name);
    await refresh();
    const created = (await getChainByName(body.name)) as ChainRead;
    const createdModels = (await getChainModels(body.name)) as ChainModelRead[];
    const modelStatusByName = modelStatusMap;

    return reply.code(201).send({ chain: chainRowToDetail(created, createdModels, modelStatusByName) });
  });

  // PUT /admin/chains/:name — update chain config and/or model membership
  app.put("/admin/chains/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    const body = parseBody(request, reply, updateChainSchema);
    if (!body) {
      return reply;
    }

    const existing = await getChainByName(name);
    if (!existing) {
      return reply.code(404).send({
        error: {
          message: `Chain '${name}' not found.`,
          type: "not_found_error",
        },
      });
    }

    if (
      body.timeout_ms === undefined &&
      body.max_retries === undefined &&
      body.chain_timeout_ms === undefined &&
      body.models === undefined
    ) {
      return reply.code(400).send({
        error: {
          message: "No fields provided to update.",
          type: "invalid_request_error",
        },
      });
    }

    // Validate model references if models are being updated
    let modelStatusMap: Map<string, string> | null = null;
    if (body.models) {
      for (const m of body.models) {
        if (m.model_name.startsWith("chain-")) {
          return reply.code(400).send({
            error: {
              message: `Chain nesting is not supported: model reference '${m.model_name}' in chain '${name}'.`,
              type: "invalid_request_error",
            },
          });
        }
      }
      const requestedNames = body.models.map((m) => m.model_name);
      modelStatusMap = await getModelStatusesByNames(requestedNames);
      for (const m of body.models) {
        if (!modelStatusMap.has(m.model_name)) {
          return reply.code(400).send({
            error: {
              message: `Model '${m.model_name}' not found. Cannot add non-existent model to chain.`,
              type: "invalid_request_error",
            },
          });
        }
      }
    }

    await runInTransaction(async () => {
      // Update chain-level fields
      const partial: Partial<Omit<ModelChainRow, "name">> = {};
      if (body.timeout_ms !== undefined) partial.timeout_ms = body.timeout_ms;
      if (body.max_retries !== undefined) partial.max_retries = body.max_retries;
      if (body.chain_timeout_ms !== undefined) partial.chain_timeout_ms = body.chain_timeout_ms;

      if (Object.keys(partial).length > 0) {
        await updateChain(name, partial);
      }

      // Replace model membership if provided
      if (body.models) {
        const chainModelRows: ChainModelRow[] = body.models.map((m, index) => ({
          chain_name: name,
          position: index,
          model_name: m.model_name,
          timeout_ms: m.timeout_ms ?? null,
          max_retries: m.max_retries ?? null,
        }));
        await replaceChainModels(name, chainModelRows);
      }
    });

    // Recalculate chain status after membership/config change
    await recalculateChainStatus(name);
    await refresh();
    const updated = (await getChainByName(name)) as ChainRead;
    const updatedModels = (await getChainModels(name)) as ChainModelRead[];
    let modelStatusByName: Map<string, string>;
    if (modelStatusMap) {
      modelStatusByName = modelStatusMap;
    } else {
      modelStatusByName = await getModelStatusesByNames(
        updatedModels.map((cm) => cm.model_name),
      );
    }

    return reply.send({ chain: chainRowToDetail(updated, updatedModels, modelStatusByName) });
  });

  // DELETE /admin/chains/:name — delete chain
  app.delete("/admin/chains/:name", async (request, reply) => {
    const { name } = request.params as { name: string };

    const existing = await getChainByName(name);
    if (!existing) {
      return reply.code(404).send({
        error: {
          message: `Chain '${name}' not found.`,
          type: "not_found_error",
        },
      });
    }

    await deleteChain(name);
    await refresh();
    return reply.code(200).send({
      message: `Chain '${name}' deleted successfully.`,
    });
  });

  // =======================================================================
  // Gateway status & config
  // =======================================================================

  // GET /admin/status — gateway status summary
  app.get("/admin/status", async (_request, reply) => {
    const models = (await getAllModels()) as ModelRead[];
    const chains = (await getAllChains()) as ChainRead[];
    const gatewayConfig = (await getGatewayConfig()) as GatewayConfigRead | null;

    const activeModels = models.filter((m) => m.status === "active").length;
    const inactiveModels = models.filter((m) => m.status === "inactive").length;

    const activeChains = chains.filter((c) => c.status === "active").length;
    const degradedChains = chains.filter((c) => c.status === "degraded").length;
    const inactiveChains = chains.filter((c) => c.status === "inactive").length;

    const now = Math.floor(Date.now() / 1000);
    const uptimeSeconds = now - START_TIME;

    const status: AdminGatewayStatus = {
      status: "ok",
      models: {
        total: models.length,
        active: activeModels,
        inactive: inactiveModels,
      },
      chains: {
        total: chains.length,
        active: activeChains,
        degraded: degradedChains,
        inactive: inactiveChains,
      },
      default_model: gatewayConfig?.default_model ?? null,
      uptime_seconds: uptimeSeconds,
    };

    return reply.send(status);
  });

  // GET /admin/database — database info
  app.get("/admin/database", async (_request, reply) => {
    const gatewayConfig = (await getGatewayConfig()) as GatewayConfigRead | null;
    const models = (await getAllModels()) as ModelRead[];
    const chains = (await getAllChains()) as ChainRead[];

    if (!gatewayConfig) {
      return reply.code(503).send({
        error: {
          message: "Gateway configuration not found in database.",
          type: "service_unavailable_error",
        },
      });
    }

    const info: AdminDatabaseInfo = {
      type: getDialect(),
      gateway_config: buildGatewayConfigInfo(gatewayConfig),
      model_count: models.length,
      chain_count: chains.length,
      // GET never mutates state; restart_required is always [] so the response
      // shape matches PATCH (Q4: stable shape across GET/PATCH).
      restart_required: [],
    };

    return reply.send(info);
  });

  // PATCH /admin/database — partial-update gateway config singleton
  app.patch("/admin/database", async (request, reply) => {
    const body = parseBody(request, reply, patchGatewayConfigSchema);
    if (!body) {
      return reply;
    }

    const existing = await getGatewayConfig();
    if (!existing) {
      return reply.code(503).send({
        error: {
          message: "Gateway configuration not found in database.",
          type: "service_unavailable_error",
        },
      });
    }

    const partial: Partial<Omit<GatewayConfigRow, "id">> = {};

    if (body.default_model !== undefined) {
      partial.default_model = body.default_model ?? null;
    }
    if (body.request_timeout_ms !== undefined) {
      partial.request_timeout_ms = body.request_timeout_ms;
    }
    if (body.max_retries !== undefined) {
      partial.max_retries = body.max_retries;
    }
    if (body.max_body_size_kb !== undefined) {
      partial.max_body_size_kb = body.max_body_size_kb;
    }
    if (body.gateway_auth_token_env !== undefined) {
      partial.gateway_auth_token_env = body.gateway_auth_token_env ?? null;
    }
    if (body.health_probe_enabled !== undefined) {
      partial.health_probe_enabled = boolToInt(body.health_probe_enabled);
    }
    if (body.cors_origin !== undefined) {
      partial.cors_origin = serialiseCorsOrigin(body.cors_origin);
    }
    if (body.copilot_proxy_enabled !== undefined) {
      partial.copilot_proxy_enabled = boolToInt(body.copilot_proxy_enabled);
    }
    if (body.copilot_proxy_require_token_auth !== undefined) {
      partial.copilot_proxy_require_token_auth = boolToInt(body.copilot_proxy_require_token_auth);
    }
    if (body.copilot_proxy_token_ttl_seconds !== undefined) {
      partial.copilot_proxy_token_ttl_seconds = body.copilot_proxy_token_ttl_seconds;
    }
    if (body.copilot_proxy_heartbeat_interval_ms !== undefined) {
      partial.copilot_proxy_heartbeat_interval_ms = body.copilot_proxy_heartbeat_interval_ms;
    }
    if (body.copilot_proxy_heartbeat_timeout_ms !== undefined) {
      partial.copilot_proxy_heartbeat_timeout_ms = body.copilot_proxy_heartbeat_timeout_ms;
    }
    if (body.copilot_proxy_max_inflight_per_connection !== undefined) {
      partial.copilot_proxy_max_inflight_per_connection = body.copilot_proxy_max_inflight_per_connection;
    }
    if (body.copilot_proxy_allowed_prefixes !== undefined) {
      partial.copilot_proxy_allowed_prefixes = serialisePrefixes(body.copilot_proxy_allowed_prefixes);
    }
    if (body.copilot_proxy_max_payload_bytes !== undefined) {
      partial.copilot_proxy_max_payload_bytes = body.copilot_proxy_max_payload_bytes;
    }
    if (body.workspace_enabled !== undefined) {
      partial.workspace_enabled = boolToInt(body.workspace_enabled);
    }
    if (body.rate_limit_rpm !== undefined) {
      partial.rate_limit_rpm = body.rate_limit_rpm;
    }
    if (body.copilot_import_enabled !== undefined) {
      partial.copilot_import_enabled = boolToInt(body.copilot_import_enabled);
    }
    if (body.copilot_import_model_filter !== undefined) {
      partial.copilot_import_model_filter = serialiseModelFilter(body.copilot_import_model_filter);
    }
    if (body.circuit_breaker_failure_threshold !== undefined) {
      partial.circuit_breaker_failure_threshold = body.circuit_breaker_failure_threshold;
    }
    if (body.circuit_breaker_cooldown_ms !== undefined) {
      partial.circuit_breaker_cooldown_ms = body.circuit_breaker_cooldown_ms;
    }
    if (body.rate_limit_map_max_entries !== undefined) {
      partial.rate_limit_map_max_entries = body.rate_limit_map_max_entries;
    }
    if (body.health_probe_quorum !== undefined) {
      partial.health_probe_quorum = body.health_probe_quorum;
    }

    if (Object.keys(partial).length === 0) {
      return reply.code(400).send({
        error: {
          message: "No fields provided to update.",
          type: "invalid_request_error",
        },
      });
    }

    // Diff restart-required fields BEFORE the write so the comparison is against
    // the live in-memory config value as it was immediately before the PATCH
    // (Q3). A no-op write (same value the running gateway already uses) does
    // NOT appear in restart_required and does NOT emit a log.warn.
    const restartRequired: string[] = [];
    for (const field of RESTART_REQUIRED_FIELDS) {
      if (!(field in partial)) continue;
      const live = liveRestartRequiredValue(field, options.config);
      const written = partial[field as keyof Omit<GatewayConfigRow, "id">];
      if (live === undefined || valuesDiffer(written, live)) {
        restartRequired.push(field);
      }
    }

    // Circuit-breaker threshold/cooldown changes are reloadable (new entries
    // pick up the refreshed value), so they never appear in restart_required.
    // Surface the new-entries-only contract via a single log.info per changed
    // field (Decision 7, Q5).
    const circuitBreakerChanged: string[] = [];
    for (const field of CIRCUIT_BREAKER_RELOADABLE_FIELDS) {
      if (field in partial) {
        circuitBreakerChanged.push(field);
      }
    }

    await updateGatewayConfig(partial);

    // Reflect the write in the live runtime config for the reloadable subset
    // (models first, then gateway settings) before constructing the response.
    await refresh();

    for (const field of restartRequired) {
      app.log.warn(
        `${field} changed but is not hot-reloadable; restart required for it to take effect`,
      );
    }

    for (const field of circuitBreakerChanged) {
      app.log.info(
        `${field} changed; applies to new circuit-breaker entries only; existing open breakers keep their previous threshold until they recover or the process restarts`,
      );
    }

    const updated = (await getGatewayConfig()) as GatewayConfigRead;
    const info: AdminDatabaseInfo = {
      type: getDialect(),
      gateway_config: buildGatewayConfigInfo(updated),
      model_count: ((await getAllModels()) as ModelRead[]).length,
      chain_count: ((await getAllChains()) as ChainRead[]).length,
      restart_required: restartRequired,
    };

    return reply.send(info);
  });
};
