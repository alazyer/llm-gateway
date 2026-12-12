/**
 * Phase 9 - Task 9.1: Unit tests for repository
 *
 * Comprehensive tests for the database repository layer.
 * Re-exports tests from db-repository.test.ts for the required path.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it, beforeEach, afterEach } from "vitest";

import { openDatabase, closeDatabase } from "../../src/db/index.js";
import { runMigrations } from "../../src/db/migrations/index.js";
import { allMigrations } from "../../src/db/migrations/all.js";
import type { ModelRow, ModelChainRow, ChainModelRow, GatewayConfigRow } from "../../src/db/types.js";
import {
  getAllModels,
  getModelByName,
  getActiveModels,
  insertModel,
  updateModelStatus,
  updateModelConnection,
  getModelsByConnection,
  reactivateOrInsertModel,
  getAllChains,
  getChainByName,
  getChainModels,
  insertChain,
  updateChainStatus,
  getChainsReferencingModel,
  getGatewayConfig,
  insertGatewayConfig,
  updateGatewayConfig,
  recalculateChainStatus,
} from "../../src/db/repository.js";

let tempDir: string;

function makeModel(overrides: Partial<ModelRow> & { name: string }): ModelRow {
  const now = Math.floor(Date.now() / 1000);
  return {
    upstream_model: overrides.upstream_model ?? overrides.name,
    base_url: overrides.base_url ?? "https://api.example.com",
    api_key_env: overrides.api_key_env ?? "API_KEY",
    owned_by: overrides.owned_by ?? "llm-gateway",
    created: overrides.created ?? now,
    supports_tools: overrides.supports_tools ?? 1,
    supports_streaming: overrides.supports_streaming ?? 1,
    input_modalities: overrides.input_modalities ?? "text",
    output_modalities: overrides.output_modalities ?? "text",
    unknown_field_mode: overrides.unknown_field_mode ?? "warn",
    unknown_field_window_requests: overrides.unknown_field_window_requests ?? 100,
    max_input_tokens: overrides.max_input_tokens ?? null,
    upstream_surface: overrides.upstream_surface ?? "chat-completions",
    source: overrides.source ?? null,
    source_prefix: overrides.source_prefix ?? null,
    connection_id: overrides.connection_id ?? null,
    status: overrides.status ?? "active",
    status_reason: overrides.status_reason ?? null,
    status_changed_at: overrides.status_changed_at ?? null,
    capabilities_json: overrides.capabilities_json ?? null,
    updated_at: overrides.updated_at ?? now,
    ...overrides,
  };
}

function makeChain(overrides: Partial<ModelChainRow> & { name: string }): ModelChainRow {
  const now = Math.floor(Date.now() / 1000);
  return {
    timeout_ms: overrides.timeout_ms ?? 30000,
    max_retries: overrides.max_retries ?? 0,
    chain_timeout_ms: overrides.chain_timeout_ms ?? null,
    status: overrides.status ?? "active",
    status_reason: overrides.status_reason ?? null,
    status_changed_at: overrides.status_changed_at ?? null,
    updated_at: overrides.updated_at ?? now,
    ...overrides,
  };
}

function makeChainModel(overrides: Partial<ChainModelRow> & { chain_name: string; position: number; model_name: string }): ChainModelRow {
  return {
    timeout_ms: overrides.timeout_ms ?? null,
    max_retries: overrides.max_retries ?? null,
    ...overrides,
  };
}

function makeGatewayConfig(overrides?: Partial<GatewayConfigRow>): GatewayConfigRow {
  return {
    id: 1,
    default_model: overrides?.default_model ?? null,
    request_timeout_ms: overrides?.request_timeout_ms ?? 30000,
    max_retries: overrides?.max_retries ?? 0,
    max_body_size_kb: overrides?.max_body_size_kb ?? 1024,
    gateway_auth_token_env: overrides?.gateway_auth_token_env ?? null,
    health_probe_enabled: overrides?.health_probe_enabled ?? 0,
    cors_origin: overrides?.cors_origin ?? null,
    copilot_proxy_enabled: overrides?.copilot_proxy_enabled ?? 0,
    copilot_proxy_require_token_auth: overrides?.copilot_proxy_require_token_auth ?? 1,
    copilot_proxy_token_ttl_seconds: overrides?.copilot_proxy_token_ttl_seconds ?? 86400,
    copilot_proxy_heartbeat_interval_ms: overrides?.copilot_proxy_heartbeat_interval_ms ?? 30000,
    copilot_proxy_heartbeat_timeout_ms: overrides?.copilot_proxy_heartbeat_timeout_ms ?? 10000,
    copilot_proxy_max_inflight_per_connection: overrides?.copilot_proxy_max_inflight_per_connection ?? 4,
    copilot_proxy_allowed_prefixes: overrides?.copilot_proxy_allowed_prefixes ?? '["copilot-"]',
    copilot_proxy_max_payload_bytes: overrides?.copilot_proxy_max_payload_bytes ?? 1048576,
    workspace_enabled: overrides?.workspace_enabled ?? 0,
    rate_limit_rpm: overrides?.rate_limit_rpm ?? 0,
    copilot_import_enabled: overrides?.copilot_import_enabled ?? 0,
    copilot_import_model_filter: overrides?.copilot_import_model_filter ?? "{}",
    circuit_breaker_failure_threshold: overrides?.circuit_breaker_failure_threshold ?? 5,
    circuit_breaker_cooldown_ms: overrides?.circuit_breaker_cooldown_ms ?? 30000,
    rate_limit_map_max_entries: overrides?.rate_limit_map_max_entries ?? 10000,
    health_probe_quorum: overrides?.health_probe_quorum ?? "all",
  };
}

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(tmpdir(), `llm-gateway-repo-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(db, allMigrations);
});

afterEach(async () => {
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Model CRUD operations
// ---------------------------------------------------------------------------

describe("Model CRUD operations", () => {
  describe("getAllModels", () => {
    it("returns an empty array when no models exist", async () => {
      const models = await getAllModels();
      expect(models).toEqual([]);
    });

    it("returns all inserted models ordered by name", async () => {
      await insertModel(makeModel({ name: "beta" }));
      await insertModel(makeModel({ name: "alpha" }));

      const models = await getAllModels();
      expect(models).toHaveLength(2);
      expect(models[0]!.name).toBe("alpha");
      expect(models[1]!.name).toBe("beta");
    });
  });

  describe("getModelByName", () => {
    it("returns null when the model does not exist", async () => {
      expect(await getModelByName("nonexistent")).toBeNull();
    });

    it("returns the matching model row", async () => {
      await insertModel(makeModel({ name: "glm-5", upstream_model: "glm-5.1" }));
      const model = (await getModelByName("glm-5"))!;
      expect(model).not.toBeNull();
      expect(model.name).toBe("glm-5");
      expect(model.upstream_model).toBe("glm-5.1");
    });
  });

  describe("getActiveModels", () => {
    it("returns only active models", async () => {
      await insertModel(makeModel({ name: "active-model", status: "active" }));
      await insertModel(makeModel({ name: "inactive-model", status: "inactive", status_reason: "Testing" }));

      const models = await getActiveModels();
      expect(models).toHaveLength(1);
      expect(models[0]!.name).toBe("active-model");
    });
  });

  describe("insertModel", () => {
    it("persists all fields correctly", async () => {
      const now = Math.floor(Date.now() / 1000);
      const model = makeModel({
        name: "copilot-gpt-4",
        upstream_model: "gpt-4",
        base_url: "https://copilot.example.com",
        api_key_env: "COPILOT_KEY",
        owned_by: "copilot",
        supports_tools: 0,
        supports_streaming: 1,
        unknown_field_mode: "enforce",
        unknown_field_window_requests: 50,
        source: "copilot-proxy",
        source_prefix: "copilot-",
        connection_id: "conn-123",
        status: "active",
        status_reason: "Initial registration",
        capabilities_json: '{"tools":true}',
        created: now,
        updated_at: now,
      });

      await insertModel(model);

      const fetched = (await getModelByName("copilot-gpt-4"))!;
      expect(fetched.name).toBe("copilot-gpt-4");
      expect(fetched.upstream_model).toBe("gpt-4");
      expect(fetched.source).toBe("copilot-proxy");
      expect(fetched.connection_id).toBe("conn-123");
    });

    it("throws on duplicate model name", async () => {
      await insertModel(makeModel({ name: "dup" }));
      await expect(insertModel(makeModel({ name: "dup" }))).rejects.toThrow();
    });
  });
});

// ---------------------------------------------------------------------------
// Status transitions
// ---------------------------------------------------------------------------

describe("Status transitions", () => {
  describe("updateModelStatus", () => {
    it("updates status, reason, and timestamps", async () => {
      await insertModel(makeModel({ name: "glm-5", status: "active" }));

      await updateModelStatus("glm-5", "inactive", "Upstream maintenance");

      const model = (await getModelByName("glm-5"))!;
      expect(model.status).toBe("inactive");
      expect(model.status_reason).toBe("Upstream maintenance");
      expect(model.status_changed_at).not.toBeNull();
      expect(model.updated_at).not.toBeNull();
    });

    it("throws when the model does not exist", async () => {
      await expect(updateModelStatus("ghost", "inactive", "No model")).rejects.toThrow("model 'ghost' not found");
    });

    it("can reactivate an inactive model", async () => {
      await insertModel(makeModel({ name: "glm-5", status: "active" }));
      await updateModelStatus("glm-5", "inactive", "Down");
      await updateModelStatus("glm-5", "active", "Back up");

      const model = (await getModelByName("glm-5"))!;
      expect(model.status).toBe("active");
      expect(model.status_reason).toBe("Back up");
    });
  });

  describe("reactivateOrInsertModel", () => {
    it("inserts a new model when no matching row exists", async () => {
      const model = makeModel({
        name: "copilot-new",
        source: "copilot-proxy",
        connection_id: "conn-1",
      });

      await reactivateOrInsertModel(model);

      const fetched = (await getModelByName("copilot-new"))!;
      expect(fetched).not.toBeNull();
      expect(fetched.status).toBe("active");
      expect(fetched.source).toBe("copilot-proxy");
    });

    it("reactivates an existing inactive copilot-proxy model", async () => {
      await insertModel(makeModel({
        name: "copilot-gpt-4",
        source: "copilot-proxy",
        status: "inactive",
        status_reason: "Copilot proxy connection closed",
        connection_id: "conn-old",
      }));

      await reactivateOrInsertModel(makeModel({
        name: "copilot-gpt-4",
        source: "copilot-proxy",
        connection_id: "conn-new",
        capabilities_json: '{"tools":true}',
      }));

      const fetched = (await getModelByName("copilot-gpt-4"))!;
      expect(fetched.status).toBe("active");
      expect(fetched.status_reason).toBe("Copilot proxy reconnected");
      expect(fetched.connection_id).toBe("conn-new");
      expect(await getAllModels()).toHaveLength(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Chain CRUD operations
// ---------------------------------------------------------------------------

describe("Chain CRUD operations", () => {
  describe("getAllChains", () => {
    it("returns an empty array when no chains exist", async () => {
      expect(await getAllChains()).toEqual([]);
    });

    it("returns all chains ordered by name", async () => {
      await insertChain(makeChain({ name: "fallback" }), []);
      await insertChain(makeChain({ name: "primary" }), []);

      const chains = await getAllChains();
      expect(chains).toHaveLength(2);
      expect(chains[0]!.name).toBe("fallback");
      expect(chains[1]!.name).toBe("primary");
    });
  });

  describe("getChainByName", () => {
    it("returns null when the chain does not exist", async () => {
      expect(await getChainByName("nonexistent")).toBeNull();
    });

    it("returns the matching chain row", async () => {
      await insertChain(makeChain({ name: "primary", timeout_ms: 5000, max_retries: 3 }), []);

      const chain = (await getChainByName("primary"))!;
      expect(chain).not.toBeNull();
      expect(chain.name).toBe("primary");
      expect(chain.timeout_ms).toBe(5000);
    });
  });

  describe("getChainModels", () => {
    it("returns chain models ordered by position", async () => {
      await insertModel(makeModel({ name: "model-a" }));
      await insertModel(makeModel({ name: "model-b" }));

      await insertChain(makeChain({ name: "fallback" }), [
        makeChainModel({ chain_name: "fallback", position: 1, model_name: "model-b" }),
        makeChainModel({ chain_name: "fallback", position: 0, model_name: "model-a" }),
      ]);

      const chainModels = await getChainModels("fallback");
      expect(chainModels).toHaveLength(2);
      expect(chainModels[0]!.position).toBe(0);
      expect(chainModels[0]!.model_name).toBe("model-a");
      expect(chainModels[1]!.position).toBe(1);
      expect(chainModels[1]!.model_name).toBe("model-b");
    });
  });

  describe("getChainsReferencingModel", () => {
    it("returns chain names that reference the given model", async () => {
      await insertModel(makeModel({ name: "shared" }));
      await insertModel(makeModel({ name: "other" }));
      await insertChain(makeChain({ name: "chain-a" }), [
        makeChainModel({ chain_name: "chain-a", position: 0, model_name: "shared" }),
      ]);
      await insertChain(makeChain({ name: "chain-b" }), [
        makeChainModel({ chain_name: "chain-b", position: 0, model_name: "shared" }),
        makeChainModel({ chain_name: "chain-b", position: 1, model_name: "other" }),
      ]);

      const chains = await getChainsReferencingModel("shared");
      expect(chains).toEqual(["chain-a", "chain-b"]);
    });
  });
});

// ---------------------------------------------------------------------------
// Chain status recalculation
// ---------------------------------------------------------------------------

describe("Chain status recalculation", () => {
  it("sets status to active when all models are active", async () => {
    await insertModel(makeModel({ name: "m1", status: "active" }));
    await insertModel(makeModel({ name: "m2", status: "active" }));
    await insertChain(makeChain({ name: "test-chain", status: "degraded" }), [
      makeChainModel({ chain_name: "test-chain", position: 0, model_name: "m1" }),
      makeChainModel({ chain_name: "test-chain", position: 1, model_name: "m2" }),
    ]);

    await recalculateChainStatus("test-chain");

    const chain = (await getChainByName("test-chain"))!;
    expect(chain.status).toBe("active");
    expect(chain.status_reason).toBe("All models active");
  });

  it("sets status to inactive when all models are inactive", async () => {
    await insertModel(makeModel({ name: "m1", status: "inactive", status_reason: "Down" }));
    await insertModel(makeModel({ name: "m2", status: "inactive", status_reason: "Down" }));
    await insertChain(makeChain({ name: "test-chain", status: "active" }), [
      makeChainModel({ chain_name: "test-chain", position: 0, model_name: "m1" }),
      makeChainModel({ chain_name: "test-chain", position: 1, model_name: "m2" }),
    ]);

    await recalculateChainStatus("test-chain");

    const chain = (await getChainByName("test-chain"))!;
    expect(chain.status).toBe("inactive");
    expect(chain.status_reason).toBe("All models inactive");
  });

  it("sets status to degraded when some models are inactive", async () => {
    await insertModel(makeModel({ name: "m1", status: "active" }));
    await insertModel(makeModel({ name: "m2", status: "inactive", status_reason: "Maintenance" }));
    await insertModel(makeModel({ name: "m3", status: "active" }));
    await insertChain(makeChain({ name: "test-chain", status: "active" }), [
      makeChainModel({ chain_name: "test-chain", position: 0, model_name: "m1" }),
      makeChainModel({ chain_name: "test-chain", position: 1, model_name: "m2" }),
      makeChainModel({ chain_name: "test-chain", position: 2, model_name: "m3" }),
    ]);

    await recalculateChainStatus("test-chain");

    const chain = (await getChainByName("test-chain"))!;
    expect(chain.status).toBe("degraded");
    expect(chain.status_reason).toBe("1 of 3 models inactive: m2");
  });

  it("handles chain with no models as inactive", async () => {
    await insertChain(makeChain({ name: "empty-chain" }), []);

    await recalculateChainStatus("empty-chain");

    const chain = (await getChainByName("empty-chain"))!;
    expect(chain.status).toBe("inactive");
    expect(chain.status_reason).toBe("No models in chain");
  });
});
