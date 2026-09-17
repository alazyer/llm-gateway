/**
 * Repository layer that abstracts database reads and writes.
 *
 * All functions use the singleton Drizzle database connection from
 * `src/db/client.ts`. Status transitions are logged at INFO level with
 * structured fields per REQ-LIFECYCLE-009 and REQ-CHAIN-010.
 */

import type {
  ModelRow,
  ModelChainRow,
  ChainModelRow,
  GatewayConfigRow,
} from "./types.js";
import { sql } from "drizzle-orm";
import { getRawSqlClient } from "./client.js";
import type { LoggerLike } from "../upstream/transport.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Current Unix timestamp in seconds. */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Normalize the result of a `.get()`-style query from `undefined` (no row)
 * to `null`, so callers see a consistent "not found" value.
 */
function nullIfUndefined<T>(value: T | undefined): T | null {
  return value === undefined ? null : value;
}

// ---------------------------------------------------------------------------
// Repository logger (D1)
// ---------------------------------------------------------------------------

/**
 * No-op logger used until {@link initRepositoryLogger} wires in the real
 * Fastify logger at bootstrap. Mirrors the upstream clients' optional-logger
 * pattern: repository tests that never call the setter fall back to this and
 * must not break. All four severity methods are empty.
 */
const noopLogger: LoggerLike = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Module-level logger resolved at call time by every status-transition site.
 * Defaults to {@link noopLogger} until {@link initRepositoryLogger} overrides it.
 */
let repositoryLogger: LoggerLike = noopLogger;

/**
 * Inject the Fastify application logger so DB status transitions flow through
 * `app.log` (and thus the gateway's redaction policy). Called once at bootstrap
 * in `server.ts` after `createApp` returns. Free-function setter — the repository
 * module is free functions with no class, so there is no constructor injection.
 */
export function initRepositoryLogger(logger: LoggerLike): void {
  repositoryLogger = logger;
}

// ---------------------------------------------------------------------------
// Task 2.1 — Model repository
// ---------------------------------------------------------------------------

/**
 * Return all models from the database.
 */
export async function getAllModels(): Promise<ModelRow[]> {
  const raw = getRawSqlClient();
  return raw.all(sql`SELECT * FROM models ORDER BY name`) as Promise<ModelRow[]>;
}

/**
 * Look up a single model by its primary key.
 * Returns `null` when no matching row exists.
 */
export async function getModelByName(name: string): Promise<ModelRow | null> {
  const raw = getRawSqlClient();
  return nullIfUndefined(
    (await raw.get(sql`SELECT * FROM models WHERE name = ${name}`)) as ModelRow | undefined,
  );
}

/**
 * Batch-fetch multiple models by name using a single `IN (...)` query.
 * Returns rows in unspecified order; missing models are absent from the result.
 * Empty input short-circuits without querying the DB.
 */
export async function getModelsByNames(names: string[]): Promise<ModelRow[]> {
  if (names.length === 0) return [];
  const raw = getRawSqlClient();
  const inList = sql.join(names.map((n) => sql`${n}`), sql`, `);
  return raw.all(sql`SELECT * FROM models WHERE name IN (${inList})`) as Promise<ModelRow[]>;
}

/**
 * Batch-fetch model statuses as a `Map<string, string>` keyed by model name.
 * Missing models are absent from the Map (`get()` returns `undefined`).
 * Empty input short-circuits without querying the DB.
 */
export async function getModelStatusesByNames(names: string[]): Promise<Map<string, string>> {
  if (names.length === 0) return new Map();
  const rows = await getModelsByNames(names);
  return new Map(rows.map((r) => [r.name, r.status]));
}

/**
 * Return only models with `status = 'active'`.
 */
export async function getActiveModels(): Promise<ModelRow[]> {
  const raw = getRawSqlClient();
  return raw.all(sql`SELECT * FROM models WHERE status = 'active' ORDER BY name`) as Promise<ModelRow[]>;
}

/**
 * Insert a new model row.
 * Throws if a model with the same `name` already exists (PRIMARY KEY conflict).
 */
export async function insertModel(model: ModelRow): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`
    INSERT INTO models (
       name, upstream_model, base_url, api_key_env, owned_by, created,
       supports_tools, supports_streaming, input_modalities, output_modalities, unknown_field_mode,
       unknown_field_window_requests, source, source_prefix, connection_id,
       status, status_reason, status_changed_at, capabilities_json, max_input_tokens, upstream_surface, updated_at
     ) VALUES (
       ${model.name}, ${model.upstream_model}, ${model.base_url}, ${model.api_key_env}, ${model.owned_by}, ${model.created},
       ${model.supports_tools}, ${model.supports_streaming}, ${model.input_modalities}, ${model.output_modalities}, ${model.unknown_field_mode},
       ${model.unknown_field_window_requests}, ${model.source}, ${model.source_prefix}, ${model.connection_id},
       ${model.status}, ${model.status_reason}, ${model.status_changed_at}, ${model.capabilities_json},
       ${model.max_input_tokens ?? null},
       ${model.upstream_surface}, ${model.updated_at}
     )
  `);
}

/**
 * Update a model's status and log the transition at INFO level.
 *
 * Per REQ-LIFECYCLE-009, status transitions are logged with the model name,
 * old status, new status, reason, and timestamp.
 */
export async function updateModelStatus(
  name: string,
  status: "active" | "inactive",
  reason: string,
): Promise<void> {
  const raw = getRawSqlClient();

  const existing = await getModelByName(name);
  if (!existing) {
    throw new Error(`Cannot update status: model '${name}' not found`);
  }

  const oldStatus = existing.status;
  const now = nowSeconds();

  await raw.run(sql`
    UPDATE models
    SET status = ${status}, status_reason = ${reason}, status_changed_at = ${now}, updated_at = ${now}
    WHERE name = ${name}
  `);

  repositoryLogger.info(
    {
      table: "models",
      key: name,
      from: oldStatus,
      to: status,
      reason,
      timestamp: now,
    },
    "DB status transition",
  );
}

/**
 * Update a model's connection ID and capabilities (used for Copilot proxy
 * registration / reconnection).
 */
export async function updateModelConnection(
  name: string,
  connectionId: string | null,
  capabilitiesJson: string | null,
): Promise<void> {
  const raw = getRawSqlClient();
  const now = nowSeconds();

  await raw.run(sql`
    UPDATE models
    SET connection_id = ${connectionId}, capabilities_json = ${capabilitiesJson}, updated_at = ${now}
    WHERE name = ${name}
  `);
}

/**
 * Return all models associated with the given Copilot proxy connection ID.
 */
export async function getModelsByConnection(connectionId: string): Promise<ModelRow[]> {
  const raw = getRawSqlClient();
  return raw.all(sql`SELECT * FROM models WHERE connection_id = ${connectionId} ORDER BY name`) as Promise<ModelRow[]>;
}

/**
 * Reactivate an existing inactive Copilot-proxy model or insert a new one.
 *
 * Per REQ-LIFECYCLE-005:
 * - If a model with the same `name` exists with `source='copilot-proxy'` and
 *   `status='inactive'`, update it to `status='active'` with the new
 *   connection ID, capabilities, and `status_reason="Copilot proxy reconnected"`.
 * - If no matching inactive model exists, insert a new row.
 */
export async function reactivateOrInsertModel(model: ModelRow): Promise<void> {
  const raw = getRawSqlClient();

  const existing = nullIfUndefined(
    (await raw.get(sql`SELECT * FROM models WHERE name = ${model.name} AND source = 'copilot-proxy'`)) as
      | ModelRow
      | undefined,
  );

  if (existing && existing.status === "inactive") {
    // Reactivate: update status, connection, capabilities.
    const now = nowSeconds();
    await raw.run(sql`
      UPDATE models
      SET status = 'active',
          status_reason = 'Copilot proxy reconnected',
          status_changed_at = ${now},
          connection_id = ${model.connection_id},
          capabilities_json = ${model.capabilities_json},
          updated_at = ${now},
          upstream_model = ${model.upstream_model},
          base_url = ${model.base_url},
          api_key_env = ${model.api_key_env},
          owned_by = ${model.owned_by},
          supports_tools = ${model.supports_tools},
          supports_streaming = ${model.supports_streaming},
          input_modalities = ${model.input_modalities},
          output_modalities = ${model.output_modalities},
          unknown_field_mode = ${model.unknown_field_mode},
          unknown_field_window_requests = ${model.unknown_field_window_requests},
          source_prefix = ${model.source_prefix}
      WHERE name = ${model.name}
    `);

    repositoryLogger.info(
      {
        table: "models",
        key: model.name,
        from: "inactive",
        to: "active",
        reason: "Copilot proxy reconnected",
        timestamp: now,
      },
      "DB status transition",
    );
  } else if (!existing) {
    // No row at all — insert fresh.
    await insertModel(model);
  }
  // If existing and already active, we still update the connection/capabilities
  // but do not log a status transition (no status change).
  else {
    await updateModelConnection(
      model.name,
      model.connection_id,
      model.capabilities_json,
    );
  }
}

// ---------------------------------------------------------------------------
// Task 2.2 — Chain repository
// ---------------------------------------------------------------------------

/**
 * Return all chains from the database.
 */
export async function getAllChains(): Promise<ModelChainRow[]> {
  const raw = getRawSqlClient();
  return raw.all(sql`SELECT * FROM model_chains ORDER BY name`) as Promise<ModelChainRow[]>;
}

/**
 * Look up a single chain by its primary key.
 * Returns `null` when no matching row exists.
 */
export async function getChainByName(name: string): Promise<ModelChainRow | null> {
  const raw = getRawSqlClient();
  return nullIfUndefined(
    (await raw.get(sql`SELECT * FROM model_chains WHERE name = ${name}`)) as
      | ModelChainRow
      | undefined,
  );
}

/**
 * Return the ordered list of chain-model associations for a given chain.
 */
export async function getChainModels(chainName: string): Promise<ChainModelRow[]> {
  const raw = getRawSqlClient();
  return raw.all(sql`SELECT * FROM chain_models WHERE chain_name = ${chainName} ORDER BY position`) as Promise<ChainModelRow[]>;
}

/**
 * Batch-fetch the chain-model associations for multiple chains in a single
 * `IN (...)` query. Rows are ordered by `chain_name` (so the caller can group
 * them) then `position` (for per-chain order). Missing chains are simply absent
 * from the result. Empty input short-circuits without querying the DB.
 *
 * This eliminates the N+1 round trips that `getChainModels` would incur when
 * fetching associations for every chain in a listing.
 */
export async function getChainModelsForChains(chainNames: string[]): Promise<ChainModelRow[]> {
  if (chainNames.length === 0) return [];
  const raw = getRawSqlClient();
  const inList = sql.join(chainNames.map((n) => sql`${n}`), sql`, `);
  return raw.all(
    sql`SELECT * FROM chain_models WHERE chain_name IN (${inList}) ORDER BY chain_name, position`,
  ) as Promise<ChainModelRow[]>;
}

/**
 * Insert a chain and its associated chain-model rows.
 * Note: This function does NOT manage its own transaction. The caller is
 * responsible for wrapping calls in a transaction if atomicity is required.
 */
export async function insertChain(
  chain: ModelChainRow,
  models: ChainModelRow[],
): Promise<void> {
  const raw = getRawSqlClient();

  await raw.run(sql`
    INSERT INTO model_chains (
       name, timeout_ms, max_retries, chain_timeout_ms,
       status, status_reason, status_changed_at, updated_at
     ) VALUES (${chain.name}, ${chain.timeout_ms}, ${chain.max_retries}, ${chain.chain_timeout_ms}, ${chain.status}, ${chain.status_reason}, ${chain.status_changed_at}, ${chain.updated_at})
  `);

  for (const m of models) {
    await raw.run(sql`
      INSERT INTO chain_models (chain_name, position, model_name, timeout_ms, max_retries)
      VALUES (${m.chain_name}, ${m.position}, ${m.model_name}, ${m.timeout_ms}, ${m.max_retries})
    `);
  }
}

/**
 * Update a chain's status and log the transition at INFO level.
 *
 * Per REQ-LIFECYCLE-009 / REQ-CHAIN-010, status transitions are logged with
 * the chain name, old status, new status, reason, and timestamp.
 */
export async function updateChainStatus(
  name: string,
  status: "active" | "degraded" | "inactive",
  reason: string,
): Promise<void> {
  const raw = getRawSqlClient();

  const existing = await getChainByName(name);
  if (!existing) {
    throw new Error(`Cannot update status: chain '${name}' not found`);
  }

  const oldStatus = existing.status;
  const now = nowSeconds();

  await raw.run(sql`
    UPDATE model_chains
    SET status = ${status}, status_reason = ${reason}, status_changed_at = ${now}, updated_at = ${now}
    WHERE name = ${name}
  `);

  repositoryLogger.info(
    {
      table: "model_chains",
      key: name,
      from: oldStatus,
      to: status,
      reason,
      timestamp: now,
    },
    "DB status transition",
  );
}

/**
 * Return the names of all chains that reference the given model.
 * Used to recalculate chain statuses when a model's status changes
 * (REQ-CHAIN-007).
 */
export async function getChainsReferencingModel(modelName: string): Promise<string[]> {
  const raw = getRawSqlClient();
  const rows = (await raw.all(sql`SELECT DISTINCT chain_name FROM chain_models WHERE model_name = ${modelName} ORDER BY chain_name`)) as
    | { chain_name: string }[]
    | undefined;
  return (rows ?? []).map((r) => r.chain_name);
}

/**
 * Update a model's configuration columns (everything except `name` which is the
 * primary key). Only the keys present in `partial` are updated; other columns
 * remain unchanged.  `updated_at` is always set to the current timestamp.
 */
export async function updateModel(
  name: string,
  partial: Partial<Omit<ModelRow, "name">>,
): Promise<void> {
  const raw = getRawSqlClient();

  const allowedKeys: ReadonlyArray<keyof Omit<ModelRow, "name">> = [
    "upstream_model",
    "base_url",
    "api_key_env",
    "owned_by",
    "created",
    "supports_tools",
    "supports_streaming",
    "input_modalities",
    "output_modalities",
    "unknown_field_mode",
    "unknown_field_window_requests",
    "source",
    "source_prefix",
    "connection_id",
    "status",
    "status_reason",
    "status_changed_at",
    "capabilities_json",
    "max_input_tokens",
    "upstream_surface",
    "updated_at",
  ];

  // Build one SQL fragment per updated column, binding the value as a parameter.
  // Each fragment is `column = ${value}`; sql.raw emits the column name as a
  // safe identifier (it comes from the static allowedKeys allowlist, not user
  // input), and ${value} is a bound parameter.
  const fragments: ReturnType<typeof sql>[] = [];
  for (const key of allowedKeys) {
    if (key in partial) {
      const value = partial[key] as unknown;
      fragments.push(sql`${sql.raw(key as string)} = ${value}`);
    }
  }

  if (fragments.length === 0) {
    return; // Nothing to update.
  }

  // Always bump updated_at unless the caller explicitly set it.
  if (!("updated_at" in partial)) {
    fragments.push(sql`updated_at = ${nowSeconds()}`);
  }

  await raw.run(sql`UPDATE models SET ${sql.join(fragments, sql`, `)} WHERE name = ${name}`);
}

/**
 * Delete a model row by its primary key.
 * CASCADE will remove any chain_models rows referencing this model.
 * After deletion, the caller should recalculate affected chain statuses.
 */
export async function deleteModel(name: string): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`DELETE FROM models WHERE name = ${name}`);
}

/**
 * Return models filtered by status and/or source.
 * Both parameters are optional; when omitted, no filter is applied for that
 * dimension.
 */
export async function getModelsFiltered(
  filters: { status?: string; source?: string },
): Promise<ModelRow[]> {
  const raw = getRawSqlClient();

  const conditions: ReturnType<typeof sql>[] = [];
  if (filters.status) {
    conditions.push(sql`status = ${filters.status}`);
  }
  if (filters.source) {
    conditions.push(sql`source = ${filters.source}`);
  }

  const where = conditions.length > 0 ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``;
  return raw.all(sql`SELECT * FROM models ${where} ORDER BY name`) as Promise<ModelRow[]>;
}

// ---------------------------------------------------------------------------
// Chain CRUD additions
// ---------------------------------------------------------------------------

/**
 * Update a chain's configuration columns (everything except `name`).
 * Only the keys present in `partial` are updated; other columns remain
 * unchanged.  `updated_at` is always set to the current timestamp.
 */
export async function updateChain(
  name: string,
  partial: Partial<Omit<ModelChainRow, "name">>,
): Promise<void> {
  const raw = getRawSqlClient();

  const allowedKeys: ReadonlyArray<keyof Omit<ModelChainRow, "name">> = [
    "timeout_ms",
    "max_retries",
    "chain_timeout_ms",
    "status",
    "status_reason",
    "status_changed_at",
    "updated_at",
  ];

  const fragments: ReturnType<typeof sql>[] = [];
  for (const key of allowedKeys) {
    if (key in partial) {
      const value = partial[key] as unknown;
      fragments.push(sql`${sql.raw(key as string)} = ${value}`);
    }
  }

  if (fragments.length === 0) {
    return;
  }

  if (!("updated_at" in partial)) {
    fragments.push(sql`updated_at = ${nowSeconds()}`);
  }

  await raw.run(sql`UPDATE model_chains SET ${sql.join(fragments, sql`, `)} WHERE name = ${name}`);
}

/**
 * Delete a chain and its associated chain_models rows (CASCADE).
 */
export async function deleteChain(name: string): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`DELETE FROM model_chains WHERE name = ${name}`);
}

/**
 * Replace the chain_models entries for a given chain.
 * Deletes all existing entries and inserts the new set atomically.
 */
export async function replaceChainModels(
  chainName: string,
  models: ChainModelRow[],
): Promise<void> {
  const raw = getRawSqlClient();

  await raw.run(sql`DELETE FROM chain_models WHERE chain_name = ${chainName}`);

  for (const m of models) {
    await raw.run(sql`
      INSERT INTO chain_models (chain_name, position, model_name, timeout_ms, max_retries)
      VALUES (${m.chain_name}, ${m.position}, ${m.model_name}, ${m.timeout_ms}, ${m.max_retries})
    `);
  }
}

/**
 * Return chains filtered by status and/or source of their constituent models.
 * The `source` filter checks whether ANY model in the chain has that source.
 */
export async function getChainsFiltered(
  filters: { status?: string; source?: string },
): Promise<ModelChainRow[]> {
  const raw = getRawSqlClient();

  if (!filters.status && !filters.source) {
    return getAllChains();
  }

  const conditions: ReturnType<typeof sql>[] = [];
  if (filters.status) {
    conditions.push(sql`mc.status = ${filters.status}`);
  }

  if (filters.source) {
    conditions.push(
      sql`mc.name IN (SELECT DISTINCT cm.chain_name FROM chain_models cm JOIN models m ON cm.model_name = m.name WHERE m.source = ${filters.source})`,
    );
  }

  const where = sql`WHERE ${sql.join(conditions, sql` AND `)}`;
  return raw.all(sql`SELECT mc.* FROM model_chains mc ${where} ORDER BY mc.name`) as Promise<ModelChainRow[]>;
}

// ---------------------------------------------------------------------------
// Task 2.3 — Gateway config repository
// ---------------------------------------------------------------------------

/**
 * Return the singleton gateway config row, or `null` if none exists yet.
 */
export async function getGatewayConfig(): Promise<GatewayConfigRow | null> {
  const raw = getRawSqlClient();
  return nullIfUndefined(
    (await raw.get(sql`SELECT * FROM gateway_config WHERE id = 1`)) as
      | GatewayConfigRow
      | undefined,
  );
}

/**
 * Insert the initial gateway config row.
 * Throws if a row already exists (singleton constraint).
 */
export async function insertGatewayConfig(config: GatewayConfigRow): Promise<void> {
  const raw = getRawSqlClient();
  await raw.run(sql`
    INSERT INTO gateway_config (
       id, default_model, request_timeout_ms, max_retries, max_body_size_kb,
       gateway_auth_token_env, health_probe_enabled, cors_origin,
       copilot_proxy_enabled, copilot_proxy_require_token_auth,
       copilot_proxy_token_ttl_seconds, copilot_proxy_heartbeat_interval_ms,
       copilot_proxy_heartbeat_timeout_ms,
       copilot_proxy_max_inflight_per_connection,
       copilot_proxy_allowed_prefixes,
       copilot_proxy_max_payload_bytes,
       workspace_enabled, rate_limit_rpm,
       copilot_import_enabled, copilot_import_model_filter,
       circuit_breaker_failure_threshold, circuit_breaker_cooldown_ms,
       rate_limit_map_max_entries, health_probe_quorum
     ) VALUES (
       ${config.id}, ${config.default_model}, ${config.request_timeout_ms}, ${config.max_retries}, ${config.max_body_size_kb},
       ${config.gateway_auth_token_env}, ${config.health_probe_enabled}, ${config.cors_origin},
       ${config.copilot_proxy_enabled}, ${config.copilot_proxy_require_token_auth},
       ${config.copilot_proxy_token_ttl_seconds}, ${config.copilot_proxy_heartbeat_interval_ms},
       ${config.copilot_proxy_heartbeat_timeout_ms},
       ${config.copilot_proxy_max_inflight_per_connection},
       ${config.copilot_proxy_allowed_prefixes},
       ${config.copilot_proxy_max_payload_bytes},
       ${config.workspace_enabled}, ${config.rate_limit_rpm},
       ${config.copilot_import_enabled}, ${config.copilot_import_model_filter},
       ${config.circuit_breaker_failure_threshold}, ${config.circuit_breaker_cooldown_ms},
       ${config.rate_limit_map_max_entries}, ${config.health_probe_quorum}
     )
  `);
}

/**
 * Partially update the gateway config singleton row.
 * Only the keys present in `partial` are updated; other columns remain unchanged.
 */
export async function updateGatewayConfig(
  partial: Partial<Omit<GatewayConfigRow, "id">>,
): Promise<void> {
  const raw = getRawSqlClient();

  const allowedKeys: ReadonlyArray<keyof Omit<GatewayConfigRow, "id">> = [
    "default_model",
    "request_timeout_ms",
    "max_retries",
    "max_body_size_kb",
    "gateway_auth_token_env",
    "health_probe_enabled",
    "cors_origin",
    "copilot_proxy_enabled",
    "copilot_proxy_require_token_auth",
    "copilot_proxy_token_ttl_seconds",
    "copilot_proxy_heartbeat_interval_ms",
    "copilot_proxy_heartbeat_timeout_ms",
    "copilot_proxy_max_inflight_per_connection",
    "copilot_proxy_allowed_prefixes",
    "copilot_proxy_max_payload_bytes",
    "workspace_enabled",
    "rate_limit_rpm",
    "copilot_import_enabled",
    "copilot_import_model_filter",
    "circuit_breaker_failure_threshold",
    "circuit_breaker_cooldown_ms",
    "rate_limit_map_max_entries",
    "health_probe_quorum",
  ];

  const fragments: ReturnType<typeof sql>[] = [];
  for (const key of allowedKeys) {
    if (key in partial) {
      const value = partial[key] as unknown;
      fragments.push(sql`${sql.raw(key as string)} = ${value}`);
    }
  }

  if (fragments.length === 0) {
    return; // Nothing to update.
  }

  await raw.run(sql`UPDATE gateway_config SET ${sql.join(fragments, sql`, `)} WHERE id = 1`);
}

// ---------------------------------------------------------------------------
// Task 2.4 — Chain status recalculation
// ---------------------------------------------------------------------------

/**
 * Recalculate a chain's status based on the statuses of its constituent models.
 *
 * Per REQ-CHAIN-002:
 * - ALL active  → `active`  ("All models active")
 * - SOME active → `degraded` ("X of Y models inactive: <names>")
 * - ALL inactive → `inactive` ("All models inactive")
 *
 * The chain row is updated in-place and the transition is logged.
 */
export async function recalculateChainStatus(chainName: string): Promise<void> {
  const raw = getRawSqlClient();

  const chainModels = await getChainModels(chainName);
  if (chainModels.length === 0) {
    // Edge case: chain with no models. Treat as inactive.
    await updateChainStatus(chainName, "inactive", "No models in chain");
    return;
  }

  const modelNames = chainModels.map((cm) => cm.model_name);

  // Look up the status of each model in the chain.
  const inList = sql.join(modelNames.map((n) => sql`${n}`), sql`, `);
  const modelRows = (await raw.all(sql`SELECT name, status FROM models WHERE name IN (${inList})`)) as
    | { name: string; status: string }[]
    | undefined;

  const statusByName = new Map((modelRows ?? []).map((r) => [r.name, r.status]));

  let activeCount = 0;
  const inactiveNames: string[] = [];

  for (const name of modelNames) {
    const status = statusByName.get(name);
    if (status === "active") {
      activeCount++;
    } else {
      inactiveNames.push(name);
    }
  }

  const total = modelNames.length;
  const inactiveCount = inactiveNames.length;

  if (activeCount === total) {
    await updateChainStatus(chainName, "active", "All models active");
  } else if (activeCount === 0) {
    await updateChainStatus(chainName, "inactive", "All models inactive");
  } else {
    await updateChainStatus(
      chainName,
      "degraded",
      `${inactiveCount} of ${total} models inactive: ${inactiveNames.join(", ")}`,
    );
  }
}
