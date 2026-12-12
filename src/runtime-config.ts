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
import { collectMetrics } from "./metrics/collector.js";
import type { LoggerLike } from "./upstream/transport.js";

/** Coerce a stored integer (0/1) boolean column to a `boolean`. */
function fromSqlBool(value: number): boolean {
  return value === 1;
}

// ---------------------------------------------------------------------------
// Runtime-config logger (D1)
// ---------------------------------------------------------------------------

/**
 * No-op logger used until {@link initRuntimeConfigLogger} wires in the real
 * Fastify logger at bootstrap. Mirrors the {@link initRepositoryLogger} pattern
 * in `src/db/repository.ts`: `refreshGatewaySettings` has a bootstrap call site
 * (via {@link applyDatabaseFallbackConfig}, before `createApp` exposes `app.log`)
 * and an admin-write call site (which does reach `app.log`), so a module-level
 * setter — not a threaded parameter — keeps `refreshGatewaySettings`'s signature
 * unchanged and gives both paths one logger. All four severity methods are empty.
 */
const noopLogger: LoggerLike = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Module-level logger resolved at call time by {@link refreshGatewaySettings}.
 * Defaults to {@link noopLogger} until {@link initRuntimeConfigLogger} overrides it.
 */
let runtimeConfigLogger: LoggerLike = noopLogger;

/**
 * Inject the Fastify application logger so gateway-config reload events flow
 * through `app.log` (and thus the gateway's redaction policy). Called once at
 * bootstrap in `server.ts` right after `initRepositoryLogger(app.log)`.
 * Free-function setter mirroring {@link initRepositoryLogger}.
 */
export function initRuntimeConfigLogger(logger: LoggerLike): void {
  runtimeConfigLogger = logger;
}

/**
 * CamelCase + native-boolean view of the `gateway_config` row as returned by
 * the Drizzle repository. The persisted row type in `src/db/types.ts` still uses
 * snake_case + integer booleans (the legacy shape); this view reflects what the
 * Drizzle queries actually return so property access is type-safe here.
 */
interface GatewayConfigView {
  id: number;
  defaultModel: string | null;
  requestTimeoutMs: number;
  maxRetries: number;
  maxBodySizeKb: number;
  gatewayAuthTokenEnv: string | null;
  healthProbeEnabled: boolean;
  corsOrigin: string | null;
  copilotProxyEnabled: boolean;
  copilotProxyRequireTokenAuth: boolean;
  copilotProxyTokenTtlSeconds: number;
  copilotProxyHeartbeatIntervalMs: number;
  copilotProxyHeartbeatTimeoutMs: number;
  copilotProxyMaxInflightPerConnection: number;
  /** Already-parsed array (Drizzle JSON mode); may be a string for legacy rows. */
  copilotProxyAllowedPrefixes: string[] | string;
  copilotProxyMaxPayloadBytes: number;
  workspaceEnabled: boolean;
  rateLimitRpm: number;
  copilotImportEnabled: boolean;
  /** Already-parsed object (Drizzle JSON mode); may be a string for legacy rows. */
  copilotImportModelFilter: CopilotImportModelFilter | string;
  circuitBreakerFailureThreshold: number;
  circuitBreakerCooldownMs: number;
  rateLimitMapMaxEntries: number;
  healthProbeQuorum: string;
}

/** Coerce a possibly-string legacy JSON column value into an array of strings. */
export function toStringArray(value: unknown): string[] {
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return value;
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
        return parsed;
      }
    } catch {
      // Fall through.
    }
  }
  return [];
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
    copilot_proxy_max_payload_bytes: 1_048_576,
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

/**
 * Map a persisted `gateway_config` row (snake_case column names, integer-encoded
 * booleans, JSON stored as TEXT) into the camelCase `GatewayConfigView` this
 * module consumes (native booleans). The raw-SQL repository returns the legacy
 * snake_case shape; this mapper performs the actual key + type conversion that
 * the `as unknown as GatewayConfigView` cast alone does not.
 */
function mapGatewayConfigView(row: GatewayConfigRow): GatewayConfigView {
  return {
    id: row.id,
    defaultModel: row.default_model,
    requestTimeoutMs: row.request_timeout_ms,
    maxRetries: row.max_retries,
    maxBodySizeKb: row.max_body_size_kb,
    gatewayAuthTokenEnv: row.gateway_auth_token_env,
    healthProbeEnabled: fromSqlBool(row.health_probe_enabled),
    corsOrigin: row.cors_origin,
    copilotProxyEnabled: fromSqlBool(row.copilot_proxy_enabled),
    copilotProxyRequireTokenAuth: fromSqlBool(row.copilot_proxy_require_token_auth),
    copilotProxyTokenTtlSeconds: row.copilot_proxy_token_ttl_seconds,
    copilotProxyHeartbeatIntervalMs: row.copilot_proxy_heartbeat_interval_ms,
    copilotProxyHeartbeatTimeoutMs: row.copilot_proxy_heartbeat_timeout_ms,
    copilotProxyMaxInflightPerConnection: row.copilot_proxy_max_inflight_per_connection,
    copilotProxyAllowedPrefixes: row.copilot_proxy_allowed_prefixes,
    copilotProxyMaxPayloadBytes: row.copilot_proxy_max_payload_bytes,
    workspaceEnabled: fromSqlBool(row.workspace_enabled),
    rateLimitRpm: row.rate_limit_rpm,
    copilotImportEnabled: fromSqlBool(row.copilot_import_enabled),
    copilotImportModelFilter: row.copilot_import_model_filter,
    circuitBreakerFailureThreshold: row.circuit_breaker_failure_threshold,
    circuitBreakerCooldownMs: row.circuit_breaker_cooldown_ms,
    rateLimitMapMaxEntries: row.rate_limit_map_max_entries,
    healthProbeQuorum: row.health_probe_quorum,
  };
}

/**
 * Ensure the `gateway_config` singleton row exists, inserting defaults when it
 * does not. Returns the row as a camelCase view (booleans native, JSON columns
 * auto-parsed).
 */
async function ensureGatewayConfigRow(): Promise<GatewayConfigView> {
  const existing = await getGatewayConfig();
  if (existing) {
    return mapGatewayConfigView(existing);
  }

  const defaults = createDefaultGatewayConfigRow();
  await insertGatewayConfig(defaults);
  // Re-read so the returned row carries the persisted values (and any DB
  // defaults) rather than the in-memory `defaults` object.
  const inserted = await getGatewayConfig();
  return mapGatewayConfigView(inserted ?? defaults);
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
 *
 * Accepts either an already-parsed object (Drizzle JSON mode) or a raw JSON
 * string (legacy/default rows).
 */
export function parseModelFilter(value: unknown): CopilotImportModelFilter {
  const parsed: unknown = typeof value === "string" ? safeJsonParse(value) : value;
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
  return {};
}

/** Best-effort JSON parse returning `null` on failure. */
function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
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
export async function refreshRuntimeModels(config: AppConfig, env: NodeJS.ProcessEnv): Promise<void> {
  const models = (await getModelsFiltered({ source: "static" })).map((row) => mapDbModelToGatewayModel(row, env));
  const modelByName = new Map(models.map((model) => [model.name, model]));

  const modelChains = await Promise.all((await getAllChains()).map(async (chainRow) => {
    const chainModels = mapChainModels(
      (await getChainModels(chainRow.name)).sort((left, right) => left.position - right.position),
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
  }));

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
export async function refreshGatewaySettings(config: AppConfig, _env: NodeJS.ProcessEnv): Promise<void> {
  const existing = await getGatewayConfig();
  if (!existing) {
    return;
  }
  const row = mapGatewayConfigView(existing);
  if (!row) {
    // No singleton row yet (should not happen post-bootstrap, but defensive):
    // leave the in-memory config untouched, parity with getGatewayConfig
    // returning null in other readers.
    return;
  }

  // Snapshot the seven reloadable fields' current values before mutating (D2),
  // so a `changedFields` transition list can be built from old vs new. `===`
  // suffices for every reloadable field (numbers, booleans, the
  // `defaultModel` string, the `healthProbeQuorum` enum).
  const nextHealthProbeQuorum = parseHealthProbeQuorum(row.healthProbeQuorum);
  const before = {
    requestTimeoutMs: config.requestTimeoutMs,
    maxRetries: config.maxRetries,
    circuitBreakerFailureThreshold: config.circuitBreakerFailureThreshold,
    circuitBreakerCooldownMs: config.circuitBreakerCooldownMs,
    healthProbeEnabled: config.healthProbeEnabled,
    healthProbeQuorum: config.healthProbeQuorum,
    defaultModel: config.defaultModel,
  };

  config.requestTimeoutMs = row.requestTimeoutMs;
  config.maxRetries = row.maxRetries;
  config.circuitBreakerFailureThreshold = row.circuitBreakerFailureThreshold;
  config.circuitBreakerCooldownMs = row.circuitBreakerCooldownMs;
  config.healthProbeEnabled = row.healthProbeEnabled;
  config.healthProbeQuorum = nextHealthProbeQuorum;

  // Only override the default model when the column is non-null, mirroring
  // applyDatabaseFallbackConfig:278 — a null column leaves the existing value.
  // Per D2, `defaultModel` is "changed" iff the column is non-null AND differs
  // from the current value; a null column means the field is untouched, not a
  // transition to report.
  if (row.defaultModel !== null) {
    config.defaultModel = row.defaultModel;
  }

  // Build the transition list of fields that actually changed (D2/D3). Only
  // reloadable fields appear; secrets and setup-bound fields are never logged.
  const transitions: Array<{ field: string; from: unknown; to: unknown }> = [];
  if (before.requestTimeoutMs !== row.requestTimeoutMs) {
    transitions.push({ field: "requestTimeoutMs", from: before.requestTimeoutMs, to: row.requestTimeoutMs });
  }
  if (before.maxRetries !== row.maxRetries) {
    transitions.push({ field: "maxRetries", from: before.maxRetries, to: row.maxRetries });
  }
  if (before.circuitBreakerFailureThreshold !== row.circuitBreakerFailureThreshold) {
    transitions.push({
      field: "circuitBreakerFailureThreshold",
      from: before.circuitBreakerFailureThreshold,
      to: row.circuitBreakerFailureThreshold,
    });
  }
  if (before.circuitBreakerCooldownMs !== row.circuitBreakerCooldownMs) {
    transitions.push({
      field: "circuitBreakerCooldownMs",
      from: before.circuitBreakerCooldownMs,
      to: row.circuitBreakerCooldownMs,
    });
  }
  if (before.healthProbeEnabled !== row.healthProbeEnabled) {
    transitions.push({ field: "healthProbeEnabled", from: before.healthProbeEnabled, to: row.healthProbeEnabled });
  }
  if (before.healthProbeQuorum !== nextHealthProbeQuorum) {
    transitions.push({ field: "healthProbeQuorum", from: before.healthProbeQuorum, to: nextHealthProbeQuorum });
  }
  // `defaultModel` only transitions when the column is non-null and differs.
  if (row.defaultModel !== null && before.defaultModel !== row.defaultModel) {
    transitions.push({ field: "defaultModel", from: before.defaultModel, to: row.defaultModel });
  }

  const outcome = transitions.length > 0 ? "applied" : "noop";
  // Pino-style call: object (context) first, message second. A swapped call
  // compiles (the first arg is `unknown`) but silently drops the context
  // object — keep this order. The noop event is emitted too (D3) so an
  // operator can distinguish "reload ran, nothing changed" from "no reload ran".
  runtimeConfigLogger.info(
    { changed: transitions.map((t) => t.field), transitions },
    "gateway config reloaded",
  );
  collectMetrics.configReloadsTotal.inc({ outcome });
}

export async function applyDatabaseFallbackConfig(
  baseConfig: AppConfig,
  _sourcePresence: ConfigSourcePresence,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AppConfig> {
  const gatewayConfig = await ensureGatewayConfigRow();

  const config: AppConfig = {
    ...baseConfig,
    requestTimeoutMs: gatewayConfig.requestTimeoutMs,
    maxRetries: gatewayConfig.maxRetries,
    maxBodySizeKb: gatewayConfig.maxBodySizeKb,
    healthProbeEnabled: gatewayConfig.healthProbeEnabled,
    copilotProxy: {
      enabled: gatewayConfig.copilotProxyEnabled,
      requireTokenAuth: gatewayConfig.copilotProxyRequireTokenAuth,
      tokenTtlSeconds: gatewayConfig.copilotProxyTokenTtlSeconds,
      heartbeatIntervalMs: gatewayConfig.copilotProxyHeartbeatIntervalMs,
      heartbeatTimeoutMs: gatewayConfig.copilotProxyHeartbeatTimeoutMs,
      maxInflightPerConnection: gatewayConfig.copilotProxyMaxInflightPerConnection,
      allowedPrefixes: toStringArray(gatewayConfig.copilotProxyAllowedPrefixes),
      // The DB gateway_config row does not store a max_tokens column; carry
      // the cap resolved from YAML/env (default 10,000) through the DB fallback.
      maxTokens: baseConfig.copilotProxy?.maxTokens ?? 10_000,
      maxPayloadBytes: gatewayConfig.copilotProxyMaxPayloadBytes,
    },
    workspace: {
      enabled: gatewayConfig.workspaceEnabled,
      storageBackend: baseConfig.workspace.storageBackend ?? "memory",
    },
    rateLimitRpm: gatewayConfig.rateLimitRpm,
    circuitBreakerFailureThreshold: gatewayConfig.circuitBreakerFailureThreshold,
    circuitBreakerCooldownMs: gatewayConfig.circuitBreakerCooldownMs,
    rateLimitMapMaxEntries: gatewayConfig.rateLimitMapMaxEntries,
    healthProbeQuorum: parseHealthProbeQuorum(gatewayConfig.healthProbeQuorum),
    copilotImport: {
      enabled: gatewayConfig.copilotImportEnabled,
      modelFilter: parseModelFilter(gatewayConfig.copilotImportModelFilter),
    },
    models: [],
    modelChains: [],
  };

  // Populate models + chains from the DB (mutates the shared object in place).
  // refreshRuntimeModels runs BEFORE refreshGatewaySettings so the
  // model-derived config.upstreamBaseUrl is current before the scalar
  // default_model is written (Q2).
  await refreshRuntimeModels(config, env);
  // Bootstrap reload: this runs during applyDatabaseFallbackConfig, BEFORE
  // server.ts can call initRuntimeConfigLogger(app.log) (the setter is wired
  // after createApp returns). At bootstrap the runtime-config logger is still
  // the noopLogger, so this reload emits no log line and no counter increment.
  // That is intended (D5): bootstrap is the initial load, not an incident-time
  // admin write, and counting it as a "reload" would be noise. The observability
  // target is the post-bootstrap admin-write path, which reaches app.log.
  await refreshGatewaySettings(config, env);
  config.upstreamBaseUrl = config.models[0]?.baseUrl ?? baseConfig.upstreamBaseUrl;

  if (gatewayConfig.defaultModel !== null) {
    config.defaultModel = gatewayConfig.defaultModel;
  }

  if (gatewayConfig.gatewayAuthTokenEnv !== null) {
    config.gatewayAuthTokenEnv = gatewayConfig.gatewayAuthTokenEnv;
  }

  const corsOrigin = parseCorsOrigin(gatewayConfig.corsOrigin);
  if (corsOrigin !== undefined) {
    config.corsOrigin = corsOrigin;
  }

  if (gatewayConfig.gatewayAuthTokenEnv) {
    const token = env[gatewayConfig.gatewayAuthTokenEnv];
    if (token) {
      config.gatewayAuthToken = token;
    }
  }

  return config;
}
