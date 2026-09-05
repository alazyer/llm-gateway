import {
  parseInputModalities,
  parseOutputModalities,
  parseUpstreamSurface,
} from "./config.js";
import type { AppConfig, ConfigSourcePresence, CopilotImportModelFilter, GatewayModelConfig } from "./config.js";
import {
  getAllChains,
  getChainModels,
  getGatewayConfig,
  getModelsFiltered,
  insertGatewayConfig,
} from "./db/repository.js";
import type { ChainModelRow, GatewayConfigRow, ModelRow } from "./db/types.js";

function fromSqlBool(value: number): boolean {
  return value === 1;
}

function createDefaultGatewayConfigRow(): GatewayConfigRow {
  return {
    id: 1,
    default_model: null,
    request_timeout_ms: 30000,
    max_retries: 0,
    max_body_size_kb: 1024,
    gateway_auth_token_env: null,
    health_probe_enabled: 0,
    cors_origin: null,
    copilot_proxy_enabled: 0,
    copilot_proxy_require_token_auth: 1,
    copilot_proxy_token_ttl_seconds: 86400,
    copilot_proxy_heartbeat_interval_ms: 30000,
    copilot_proxy_heartbeat_timeout_ms: 10000,
    copilot_proxy_max_inflight_per_connection: 4,
    copilot_proxy_allowed_prefixes: "[\"copilot-\"]",
    workspace_enabled: 0,
    // Reconciled with the gateway-auth-hardening spec (default 60). NOT breaking:
    // the limiter is inert without `gateway_auth_token_env` configured, so an
    // unauthenticated default deployment is unaffected.
    rate_limit_rpm: 60,
    copilot_import_enabled: 0,
    copilot_import_model_filter: "{}",
    circuit_breaker_failure_threshold: 5,
    circuit_breaker_cooldown_ms: 30000,
    rate_limit_map_max_entries: 10000,
    health_probe_quorum: "all",
  };
}

function ensureGatewayConfigRow(): GatewayConfigRow {
  const existing = getGatewayConfig();
  if (existing) {
    return existing;
  }

  const defaults = createDefaultGatewayConfigRow();
  insertGatewayConfig(defaults);
  return defaults;
}

function parseCorsOrigin(value: string | null): string | string[] | undefined {
  if (value === null) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed;
    }
  } catch {
    // Keep the stored string when it is not JSON.
  }

  return value;
}

/**
 * Parse the `copilot_import_model_filter` JSON column into the
 * `{ include?, exclude? }` shape. Falls back to an empty filter on any parse
 * error or shape mismatch, mirroring `parseCorsOrigin`'s defensive stance.
 */
function parseModelFilter(value: string): CopilotImportModelFilter {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const filter: CopilotImportModelFilter = {};
      if (Array.isArray(obj.include) && obj.include.every((v) => typeof v === "string")) {
        filter.include = obj.include;
      }
      if (Array.isArray(obj.exclude) && obj.exclude.every((v) => typeof v === "string")) {
        filter.exclude = obj.exclude;
      }
      return filter;
    }
  } catch {
    // Fall through to the empty filter.
  }
  return {};
}

/**
 * Coerce a raw `health_probe_quorum` DB row value into the validated enum,
 * falling back to the default `"all"` for any unrecognized value. The column is
 * NOT NULL with a validated default, so the fallback only guards against
 * manually-edited rows — parity with {@link parseUpstreamSurface}.
 */
function parseHealthProbeQuorum(raw: string | null | undefined): "all" | "majority" {
  return raw === "majority" ? "majority" : "all";
}

function mapDbModelToGatewayModel(row: ModelRow, env: NodeJS.ProcessEnv): GatewayModelConfig {
  const apiKeyEnv = row.api_key_env.trim();
  const apiKey = apiKeyEnv ? env[apiKeyEnv] : undefined;

  return {
    name: row.name,
    upstreamModel: row.upstream_model,
    baseUrl: row.base_url,
    apiKey,
    apiKeyEnv,
    ownedBy: row.owned_by,
    created: row.created,
    supportsTools: fromSqlBool(row.supports_tools),
    supportsStreaming: fromSqlBool(row.supports_streaming),
    inputModalities: parseInputModalities(row.input_modalities),
    outputModalities: parseOutputModalities(row.output_modalities),
    unknownFieldMode: row.unknown_field_mode === "enforce" ? "enforce" : "warn",
    unknownFieldWindowRequests: row.unknown_field_window_requests,
    maxInputTokens: row.max_input_tokens,
    upstreamSurface: parseUpstreamSurface(row.upstream_surface),
    status: row.status === "inactive" ? "inactive" : "active",
    statusReason: row.status_reason,
    statusChangedAt: row.status_changed_at,
  };
}

function createBrokenModelConfig(modelName: string): GatewayModelConfig {
  const now = Math.floor(Date.now() / 1000);
  return {
    name: modelName,
    upstreamModel: modelName,
    baseUrl: "",
    apiKey: undefined,
    apiKeyEnv: "",
    ownedBy: "llm-gateway",
    created: now,
    supportsTools: true,
    supportsStreaming: true,
    inputModalities: ["text"],
    outputModalities: ["text"],
    unknownFieldMode: "warn",
    unknownFieldWindowRequests: 100,
    maxInputTokens: null,
    upstreamSurface: "chat-completions",
    status: "inactive",
    statusReason: "Missing model row in database.",
    statusChangedAt: now,
  };
}

function mapChainModels(
  rows: ChainModelRow[],
  modelByName: ReadonlyMap<string, GatewayModelConfig>,
  chainTimeoutMs: number,
  chainMaxRetries: number,
): Array<{
  name: string;
  modelConfig: GatewayModelConfig;
  timeoutMs: number;
  maxRetries: number;
}> {
  return rows.map((entry) => {
    const modelConfig = modelByName.get(entry.model_name) ?? createBrokenModelConfig(entry.model_name);

    return {
      name: entry.model_name,
      modelConfig,
      timeoutMs: entry.timeout_ms ?? chainTimeoutMs,
      maxRetries: entry.max_retries ?? chainMaxRetries,
    };
  });
}

/**
 * Rebuild the in-memory `models` and `modelChains` arrays on the shared
 * `AppConfig` from the current database state, in place.
 *
 * Called at startup (via {@link applyDatabaseFallbackConfig}) and after every
 * admin write that changes models or chains. Because every route plugin closes
 * over the same `config` reference (see `src/app.ts`), an in-place mutation here
 * is immediately visible to `/v1/models` discovery, `resolveModel` routing, and
 * the ai-chat capability gate — keeping the admin view and the runtime view
 * consistent without a restart.
 *
 * Gateway-level fields (timeouts, CORS, auth, default model) are intentionally
 * NOT refreshed here; they are governed by the gateway-config singleton and are
 * not changed by model/chain writes.
 */
export function refreshRuntimeModels(config: AppConfig, env: NodeJS.ProcessEnv): void {
  const models = getModelsFiltered({ source: "static" }).map((row) => mapDbModelToGatewayModel(row, env));
  const modelByName = new Map(models.map((model) => [model.name, model]));

  const modelChains = getAllChains().map((chainRow) => {
    const chainModels = mapChainModels(
      getChainModels(chainRow.name).sort((left, right) => left.position - right.position),
      modelByName,
      chainRow.timeout_ms,
      chainRow.max_retries,
    );
    const activeModels = chainModels.filter((entry) => entry.modelConfig.status === "active").length;

    return {
      name: chainRow.name,
      models: chainModels,
      timeoutMs: chainRow.timeout_ms,
      maxRetries: chainRow.max_retries,
      ...(chainRow.chain_timeout_ms !== null ? { chainTimeoutMs: chainRow.chain_timeout_ms } : {}),
      status: chainRow.status,
      statusReason: chainRow.status_reason,
      statusChangedAt: chainRow.status_changed_at,
      activeModels,
      totalModels: chainModels.length,
    };
  });

  config.models = models;
  config.modelChains = modelChains;
}

/**
 * Re-read the reloadable subset of the `gateway_config` DB singleton and mutate
 * the shared {@link AppConfig} in-place. Called at bootstrap (via
 * {@link applyDatabaseFallbackConfig}) and after every admin write to
 * `PATCH /admin/database`, so bootstrap and post-bootstrap reload share one
 * reader.
 *
 * The reloadable fields are exactly the gateway-level fields read through
 * `config.<field>` at request/call time (timeouts, retries, circuit-breaker
 * thresholds, health-probe settings, default model). Because every consumer
 * closes over the same mutable `config` reference, an in-place mutation here is
 * immediately visible to the next request — no restart, no hook re-registration.
 *
 * This does NOT refresh models/chains (that is {@link refreshRuntimeModels})
 * and does NOT touch restart-required fields (CORS, auth `onRequest` hook,
 * body-size limit, `gateway_auth_token_env`, `upstreamBaseUrl` — those are
 * setup-bound; see the `gateway-config-reload` spec). `config.upstreamBaseUrl`
 * is model-derived and owned by `refreshRuntimeModels`; it is intentionally not
 * touched here.
 *
 * `default_model` is only overridden when the DB row carries a non-null value,
 * preserving the existing "only override if non-null" stance from
 * `applyDatabaseFallbackConfig` (a null `default_model` column leaves the
 * in-memory value unchanged).
 */
export function refreshGatewaySettings(config: AppConfig, _env: NodeJS.ProcessEnv): void {
  const row = getGatewayConfig();
  if (!row) {
    // No singleton row yet (should not happen post-bootstrap, but defensive):
    // leave the in-memory config untouched, parity with getGatewayConfig
    // returning null in other readers.
    return;
  }

  config.requestTimeoutMs = row.request_timeout_ms;
  config.maxRetries = row.max_retries;
  config.circuitBreakerFailureThreshold = row.circuit_breaker_failure_threshold;
  config.circuitBreakerCooldownMs = row.circuit_breaker_cooldown_ms;
  config.healthProbeEnabled = fromSqlBool(row.health_probe_enabled);
  config.healthProbeQuorum = parseHealthProbeQuorum(row.health_probe_quorum);

  // Only override the default model when the column is non-null, mirroring
  // applyDatabaseFallbackConfig:278 — a null column leaves the existing value.
  if (row.default_model !== null) {
    config.defaultModel = row.default_model;
  }
}

export function applyDatabaseFallbackConfig(
  baseConfig: AppConfig,
  _sourcePresence: ConfigSourcePresence,
  env: NodeJS.ProcessEnv = process.env,
): AppConfig {
  const gatewayConfig = ensureGatewayConfigRow();

  const config: AppConfig = {
    ...baseConfig,
    requestTimeoutMs: gatewayConfig.request_timeout_ms,
    maxRetries: gatewayConfig.max_retries,
    maxBodySizeKb: gatewayConfig.max_body_size_kb,
    healthProbeEnabled: gatewayConfig.health_probe_enabled === 1,
    copilotProxy: {
      enabled: gatewayConfig.copilot_proxy_enabled === 1,
      requireTokenAuth: gatewayConfig.copilot_proxy_require_token_auth === 1,
      tokenTtlSeconds: gatewayConfig.copilot_proxy_token_ttl_seconds,
      heartbeatIntervalMs: gatewayConfig.copilot_proxy_heartbeat_interval_ms,
      heartbeatTimeoutMs: gatewayConfig.copilot_proxy_heartbeat_timeout_ms,
      maxInflightPerConnection: gatewayConfig.copilot_proxy_max_inflight_per_connection,
      allowedPrefixes: JSON.parse(gatewayConfig.copilot_proxy_allowed_prefixes) as string[],
      // The DB gateway_config row does not store a max_tokens column; carry
      // the cap resolved from YAML/env (default 10,000) through the DB fallback.
      maxTokens: baseConfig.copilotProxy?.maxTokens ?? 10_000,
    },
    workspace: {
      enabled: gatewayConfig.workspace_enabled === 1,
    },
    rateLimitRpm: gatewayConfig.rate_limit_rpm,
    circuitBreakerFailureThreshold: gatewayConfig.circuit_breaker_failure_threshold,
    circuitBreakerCooldownMs: gatewayConfig.circuit_breaker_cooldown_ms,
    rateLimitMapMaxEntries: gatewayConfig.rate_limit_map_max_entries,
    healthProbeQuorum: parseHealthProbeQuorum(gatewayConfig.health_probe_quorum),
    copilotImport: {
      enabled: gatewayConfig.copilot_import_enabled === 1,
      modelFilter: parseModelFilter(gatewayConfig.copilot_import_model_filter),
    },
    models: [],
    modelChains: [],
  };

  // Populate models + chains from the DB (mutates the shared object in place).
  // refreshRuntimeModels runs BEFORE refreshGatewaySettings so the
  // model-derived config.upstreamBaseUrl is current before the scalar
  // default_model is written (Q2).
  refreshRuntimeModels(config, env);
  refreshGatewaySettings(config, env);
  config.upstreamBaseUrl = config.models[0]?.baseUrl ?? baseConfig.upstreamBaseUrl;

  if (gatewayConfig.default_model !== null) {
    config.defaultModel = gatewayConfig.default_model;
  }

  if (gatewayConfig.gateway_auth_token_env !== null) {
    config.gatewayAuthTokenEnv = gatewayConfig.gateway_auth_token_env;
  }

  const corsOrigin = parseCorsOrigin(gatewayConfig.cors_origin);
  if (corsOrigin !== undefined) {
    config.corsOrigin = corsOrigin;
  }

  if (gatewayConfig.gateway_auth_token_env) {
    const token = env[gatewayConfig.gateway_auth_token_env];
    if (token) {
      config.gatewayAuthToken = token;
    }
  }

  return config;
}
