import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { sql } from "drizzle-orm";

import { openDatabase, closeDatabase, getDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import type { ModelRow, ModelChainRow, ChainModelRow, GatewayConfigRow } from "../src/db/types.js";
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
} from "../src/db/repository.js";

let tempDir: string;

/** Helper: create a minimal ModelRow with sensible defaults. */
function makeModel(overrides: Partial<ModelRow> & { name: string }): ModelRow {
  return {
    upstream_model: overrides.upstream_model ?? overrides.name,
    base_url: overrides.base_url ?? "https://api.example.com",
    api_key_env: overrides.api_key_env ?? "API_KEY",
    owned_by: overrides.owned_by ?? "llm-gateway",
    created: overrides.created ?? Math.floor(Date.now() / 1000),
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
    updated_at: overrides.updated_at ?? Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

/** Helper: create a minimal ModelChainRow with sensible defaults. */
function makeChain(overrides: Partial<ModelChainRow> & { name: string }): ModelChainRow {
  return {
    timeout_ms: overrides.timeout_ms ?? 30000,
    max_retries: overrides.max_retries ?? 0,
    chain_timeout_ms: overrides.chain_timeout_ms ?? null,
    status: overrides.status ?? "active",
    status_reason: overrides.status_reason ?? null,
    status_changed_at: overrides.status_changed_at ?? null,
    updated_at: overrides.updated_at ?? Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

/** Helper: create a minimal ChainModelRow. */
function makeChainModel(overrides: Partial<ChainModelRow> & { chain_name: string; position: number; model_name: string }): ChainModelRow {
  return {
    timeout_ms: overrides.timeout_ms ?? null,
    max_retries: overrides.max_retries ?? null,
    ...overrides,
  };
}

/** Helper: create a minimal GatewayConfigRow. */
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
// Task 2.1 — Model repository tests
// ---------------------------------------------------------------------------

describe("Model repository", () => {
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

    it("returns empty when all models are inactive", async () => {
      await insertModel(makeModel({ name: "off", status: "inactive", status_reason: "Down" }));
      expect(await getActiveModels()).toEqual([]);
    });
  });

  describe("insertModel", () => {
    it("persists all fields correctly", async () => {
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
        created: 1700000000,
        updated_at: 1700000000,
      });

      await insertModel(model);

      const fetched = (await getModelByName("copilot-gpt-4"))!;
      expect(fetched.name).toBe("copilot-gpt-4");
      expect(fetched.upstream_model).toBe("gpt-4");
      expect(fetched.base_url).toBe("https://copilot.example.com");
      expect(fetched.api_key_env).toBe("COPILOT_KEY");
      expect(fetched.owned_by).toBe("copilot");
      expect(fetched.supports_tools).toBe(0);
      expect(fetched.supports_streaming).toBe(1);
      expect(fetched.unknown_field_mode).toBe("enforce");
      expect(fetched.unknown_field_window_requests).toBe(50);
      expect(fetched.source).toBe("copilot-proxy");
      expect(fetched.source_prefix).toBe("copilot-");
      expect(fetched.connection_id).toBe("conn-123");
      expect(fetched.status).toBe("active");
      expect(fetched.status_reason).toBe("Initial registration");
      expect(fetched.capabilities_json).toBe('{"tools":true}');
      expect(fetched.created).toBe(1700000000);
    });

    it("throws on duplicate model name", async () => {
      await insertModel(makeModel({ name: "dup" }));
      await expect(insertModel(makeModel({ name: "dup" }))).rejects.toThrow();
    });
  });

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
      await expect(
        updateModelStatus("ghost", "inactive", "No model"),
      ).rejects.toThrow("model 'ghost' not found");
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

  describe("updateModelConnection", () => {
    it("updates connection_id and capabilities_json", async () => {
      await insertModel(makeModel({ name: "copilot-model", connection_id: "conn-old", capabilities_json: null }));

      await updateModelConnection("copilot-model", "conn-new", '{"streaming":true}');

      const model = (await getModelByName("copilot-model"))!;
      expect(model.connection_id).toBe("conn-new");
      expect(model.capabilities_json).toBe('{"streaming":true}');
    });

    it("can clear connection_id by passing null", async () => {
      await insertModel(makeModel({ name: "copilot-model", connection_id: "conn-old" }));

      await updateModelConnection("copilot-model", null, null);

      const model = (await getModelByName("copilot-model"))!;
      expect(model.connection_id).toBeNull();
      expect(model.capabilities_json).toBeNull();
    });
  });

  describe("getModelsByConnection", () => {
    it("returns models matching the connection ID", async () => {
      await insertModel(makeModel({ name: "a", connection_id: "conn-1" }));
      await insertModel(makeModel({ name: "b", connection_id: "conn-2" }));
      await insertModel(makeModel({ name: "c", connection_id: "conn-1" }));

      const models = await getModelsByConnection("conn-1");
      expect(models).toHaveLength(2);
      expect(models.map((m) => m.name).sort()).toEqual(["a", "c"]);
    });

    it("returns empty for unknown connection ID", async () => {
      await insertModel(makeModel({ name: "a", connection_id: "conn-1" }));
      expect(await getModelsByConnection("conn-999")).toEqual([]);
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
      // Insert an inactive copilot-proxy model (simulating prior disconnection).
      await insertModel(makeModel({
        name: "copilot-gpt-4",
        source: "copilot-proxy",
        status: "inactive",
        status_reason: "Copilot proxy connection closed",
        connection_id: "conn-old",
      }));

      // Reconnect with same name.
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
      expect(fetched.capabilities_json).toBe('{"tools":true}');
      expect(fetched.status_changed_at).not.toBeNull();

      // Should NOT have inserted a duplicate.
      expect(await getAllModels()).toHaveLength(1);
    });

    it("updates connection for an already-active copilot-proxy model", async () => {
      await insertModel(makeModel({
        name: "copilot-gpt-4",
        source: "copilot-proxy",
        status: "active",
        connection_id: "conn-old",
      }));

      await reactivateOrInsertModel(makeModel({
        name: "copilot-gpt-4",
        source: "copilot-proxy",
        connection_id: "conn-new",
        capabilities_json: '{"updated":true}',
      }));

      const fetched = (await getModelByName("copilot-gpt-4"))!;
      expect(fetched.status).toBe("active"); // Still active, no status change.
      expect(fetched.connection_id).toBe("conn-new");
      expect(fetched.capabilities_json).toBe('{"updated":true}');

      // No duplicate.
      expect(await getAllModels()).toHaveLength(1);
    });

    it("throws when a copilot-proxy model shares name with an existing static model", async () => {
      // A static model with the same name — should NOT match the reactivation logic.
      await insertModel(makeModel({
        name: "copilot-gpt-4",
        source: "static",
        status: "inactive",
      }));

      // Attempt to reactivate as copilot-proxy source.
      // The existing row is source='static', so the reactivation check does not match.
      // The insert path will then hit a PRIMARY KEY conflict.
      await expect(
        reactivateOrInsertModel(makeModel({
          name: "copilot-gpt-4",
          source: "copilot-proxy",
          connection_id: "conn-1",
        })),
      ).rejects.toThrow();

      // The original static model is unchanged.
      const model = (await getModelByName("copilot-gpt-4"))!;
      expect(model.source).toBe("static");
      expect(model.status).toBe("inactive");
    });
  });
});

// ---------------------------------------------------------------------------
// Task 2.2 — Chain repository tests
// ---------------------------------------------------------------------------

describe("Chain repository", () => {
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
      expect(chain.max_retries).toBe(3);
    });
  });

  describe("getChainModels", () => {
    it("returns empty array when chain has no models", async () => {
      await insertChain(makeChain({ name: "empty" }), []);
      expect(await getChainModels("empty")).toEqual([]);
    });

    it("returns chain models ordered by position", async () => {
      const chain = makeChain({ name: "fallback" });
      const models = [
        makeChainModel({ chain_name: "fallback", position: 1, model_name: "model-b" }),
        makeChainModel({ chain_name: "fallback", position: 0, model_name: "model-a" }),
      ];

      // Insert the referenced models first.
      await insertModel(makeModel({ name: "model-a" }));
      await insertModel(makeModel({ name: "model-b" }));

      await insertChain(chain, models);

      const chainModels = await getChainModels("fallback");
      expect(chainModels).toHaveLength(2);
      expect(chainModels[0]!.position).toBe(0);
      expect(chainModels[0]!.model_name).toBe("model-a");
      expect(chainModels[1]!.position).toBe(1);
      expect(chainModels[1]!.model_name).toBe("model-b");
    });

    it("includes timeout_ms and max_reries overrides", async () => {
      await insertModel(makeModel({ name: "model-a" }));
      await insertChain(makeChain({ name: "test" }), [
        makeChainModel({ chain_name: "test", position: 0, model_name: "model-a", timeout_ms: 10000, max_retries: 2 }),
      ]);

      const cm = await getChainModels("test");
      expect(cm[0]!.timeout_ms).toBe(10000);
      expect(cm[0]!.max_retries).toBe(2);
    });
  });

  describe("insertChain", () => {
    it("inserts chain row and chain-model rows atomically", async () => {
      await insertModel(makeModel({ name: "m1" }));
      await insertModel(makeModel({ name: "m2" }));

      await insertChain(
        makeChain({ name: "chain-1", timeout_ms: 10000, max_retries: 1, chain_timeout_ms: 20000 }),
        [
          makeChainModel({ chain_name: "chain-1", position: 0, model_name: "m1" }),
          makeChainModel({ chain_name: "chain-1", position: 1, model_name: "m2" }),
        ],
      );

      const chain = (await getChainByName("chain-1"))!;
      expect(chain).not.toBeNull();
      expect(chain.timeout_ms).toBe(10000);
      expect(chain.chain_timeout_ms).toBe(20000);

      const models = await getChainModels("chain-1");
      expect(models).toHaveLength(2);
    });

    it("rolls back chain-model inserts if the chain insert fails (duplicate name)", async () => {
      await insertModel(makeModel({ name: "m1" }));
      await insertChain(makeChain({ name: "dup" }), []);

      // Second insert with same name should fail, and no stray chain_model rows.
      await expect(
        insertChain(
          makeChain({ name: "dup" }),
          [makeChainModel({ chain_name: "dup", position: 0, model_name: "m1" })],
        ),
      ).rejects.toThrow();

      // Verify no chain_model rows were left behind.
      const db = getDatabase();
      const raw = db as unknown as {
        all(q: ReturnType<typeof sql>): Promise<any[]>;
        get(q: ReturnType<typeof sql>): Promise<any>;
        run(q: ReturnType<typeof sql>): Promise<unknown>;
      };
      const rows = await raw.get(sql`SELECT COUNT(*) AS cnt FROM chain_models`) as { cnt: number };
      expect(rows.cnt).toBe(0);
    });
  });

  describe("updateChainStatus", () => {
    it("updates chain status, reason, and timestamps", async () => {
      await insertChain(makeChain({ name: "my-chain", status: "active" }), []);

      await updateChainStatus("my-chain", "degraded", "1 of 2 models inactive: model-b");

      const chain = (await getChainByName("my-chain"))!;
      expect(chain.status).toBe("degraded");
      expect(chain.status_reason).toBe("1 of 2 models inactive: model-b");
      expect(chain.status_changed_at).not.toBeNull();
      expect(chain.updated_at).not.toBeNull();
    });

    it("throws when the chain does not exist", async () => {
      await expect(
        updateChainStatus("ghost", "inactive", "No chain"),
      ).rejects.toThrow("chain 'ghost' not found");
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
      await insertChain(makeChain({ name: "chain-c" }), [
        makeChainModel({ chain_name: "chain-c", position: 0, model_name: "other" }),
      ]);

      const chains = await getChainsReferencingModel("shared");
      expect(chains).toEqual(["chain-a", "chain-b"]);
    });

    it("returns empty when the model is not in any chain", async () => {
      await insertModel(makeModel({ name: "solo" }));
      expect(await getChainsReferencingModel("solo")).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// Task 2.3 — Gateway config repository tests
// ---------------------------------------------------------------------------

describe("Gateway config repository", () => {
  describe("getGatewayConfig", () => {
    it("returns null when no config row exists", async () => {
      expect(await getGatewayConfig()).toBeNull();
    });

    it("returns the singleton config row after insertion", async () => {
      await insertGatewayConfig(makeGatewayConfig({ default_model: "glm-5" }));

      const config = (await getGatewayConfig())!;
      expect(config).not.toBeNull();
      expect(config.default_model).toBe("glm-5");
      expect(config.id).toBe(1);
    });
  });

  describe("insertGatewayConfig", () => {
    it("persists all fields correctly", async () => {
      const config = makeGatewayConfig({
        default_model: "glm-5",
        request_timeout_ms: 60000,
        max_retries: 2,
        max_body_size_kb: 2048,
        gateway_auth_token_env: "GW_TOKEN",
        health_probe_enabled: 1,
        cors_origin: "*",
        copilot_proxy_enabled: 1,
        copilot_proxy_require_token_auth: 0,
        copilot_proxy_token_ttl_seconds: 43200,
        copilot_proxy_heartbeat_interval_ms: 15000,
        copilot_proxy_heartbeat_timeout_ms: 5000,
        copilot_proxy_max_inflight_per_connection: 8,
        copilot_proxy_allowed_prefixes: '["copilot-", "ext-"]',
      });

      await insertGatewayConfig(config);

      const fetched = (await getGatewayConfig())!;
      expect(fetched.default_model).toBe("glm-5");
      expect(fetched.request_timeout_ms).toBe(60000);
      expect(fetched.max_retries).toBe(2);
      expect(fetched.max_body_size_kb).toBe(2048);
      expect(fetched.gateway_auth_token_env).toBe("GW_TOKEN");
      expect(fetched.health_probe_enabled).toBe(1);
      expect(fetched.cors_origin).toBe("*");
      expect(fetched.copilot_proxy_enabled).toBe(1);
      expect(fetched.copilot_proxy_require_token_auth).toBe(0);
      expect(fetched.copilot_proxy_token_ttl_seconds).toBe(43200);
      expect(fetched.copilot_proxy_heartbeat_interval_ms).toBe(15000);
      expect(fetched.copilot_proxy_heartbeat_timeout_ms).toBe(5000);
      expect(fetched.copilot_proxy_max_inflight_per_connection).toBe(8);
      expect(fetched.copilot_proxy_allowed_prefixes).toBe('["copilot-", "ext-"]');
    });

    it("throws on duplicate insert (singleton)", async () => {
      await insertGatewayConfig(makeGatewayConfig());
      await expect(insertGatewayConfig(makeGatewayConfig())).rejects.toThrow();
    });
  });

  describe("updateGatewayConfig", () => {
    it("updates only the specified fields", async () => {
      await insertGatewayConfig(makeGatewayConfig({
        default_model: "glm-5",
        request_timeout_ms: 30000,
        max_retries: 0,
      }));

      await updateGatewayConfig({
        default_model: "deepseek-v4",
        max_retries: 3,
      });

      const config = (await getGatewayConfig())!;
      expect(config.default_model).toBe("deepseek-v4");
      expect(config.max_retries).toBe(3);
      // Unchanged fields.
      expect(config.request_timeout_ms).toBe(30000);
    });

    it("is a no-op when called with an empty partial", async () => {
      await insertGatewayConfig(makeGatewayConfig({ default_model: "glm-5" }));

      await updateGatewayConfig({});

      const config = (await getGatewayConfig())!;
      expect(config.default_model).toBe("glm-5");
    });

    it("can set fields to null", async () => {
      await insertGatewayConfig(makeGatewayConfig({ default_model: "glm-5" }));

      await updateGatewayConfig({ default_model: null });

      const config = (await getGatewayConfig())!;
      expect(config.default_model).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// Task 2.4 — Chain status recalculation tests
// ---------------------------------------------------------------------------

describe("Chain status recalculation", () => {
  it("sets status to 'active' when all models are active", async () => {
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

  it("sets status to 'inactive' when all models are inactive", async () => {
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

  it("sets status to 'degraded' when some models are inactive", async () => {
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

  it("handles multiple inactive models in the reason string", async () => {
    await insertModel(makeModel({ name: "m1", status: "active" }));
    await insertModel(makeModel({ name: "m2", status: "inactive", status_reason: "Down" }));
    await insertModel(makeModel({ name: "m3", status: "inactive", status_reason: "Down" }));
    await insertChain(makeChain({ name: "test-chain" }), [
      makeChainModel({ chain_name: "test-chain", position: 0, model_name: "m1" }),
      makeChainModel({ chain_name: "test-chain", position: 1, model_name: "m2" }),
      makeChainModel({ chain_name: "test-chain", position: 2, model_name: "m3" }),
    ]);

    await recalculateChainStatus("test-chain");

    const chain = (await getChainByName("test-chain"))!;
    expect(chain.status).toBe("degraded");
    expect(chain.status_reason).toBe("2 of 3 models inactive: m2, m3");
  });

  it("handles chain with a single model going inactive", async () => {
    await insertModel(makeModel({ name: "m1", status: "inactive", status_reason: "Offline" }));
    await insertChain(makeChain({ name: "solo-chain" }), [
      makeChainModel({ chain_name: "solo-chain", position: 0, model_name: "m1" }),
    ]);

    await recalculateChainStatus("solo-chain");

    const chain = (await getChainByName("solo-chain"))!;
    expect(chain.status).toBe("inactive");
    expect(chain.status_reason).toBe("All models inactive");
  });

  it("handles chain with no models as inactive", async () => {
    await insertChain(makeChain({ name: "empty-chain" }), []);

    await recalculateChainStatus("empty-chain");

    const chain = (await getChainByName("empty-chain"))!;
    expect(chain.status).toBe("inactive");
    expect(chain.status_reason).toBe("No models in chain");
  });

  it("updates status_changed_at and updated_at on recalculation", async () => {
    await insertModel(makeModel({ name: "m1", status: "active" }));
    await insertChain(makeChain({ name: "test-chain", status: "degraded", status_reason: "Old reason", status_changed_at: 0, updated_at: 0 }), [
      makeChainModel({ chain_name: "test-chain", position: 0, model_name: "m1" }),
    ]);

    await recalculateChainStatus("test-chain");

    const chain = (await getChainByName("test-chain"))!;
    expect(chain.status_changed_at).toBeGreaterThan(0);
    expect(chain.updated_at).toBeGreaterThan(0);
  });

  it("recalculates correctly when a model is reactivated", async () => {
    // Start with one active, one inactive.
    await insertModel(makeModel({ name: "m1", status: "active" }));
    await insertModel(makeModel({ name: "m2", status: "inactive", status_reason: "Down" }));
    await insertChain(makeChain({ name: "test-chain" }), [
      makeChainModel({ chain_name: "test-chain", position: 0, model_name: "m1" }),
      makeChainModel({ chain_name: "test-chain", position: 1, model_name: "m2" }),
    ]);

    await recalculateChainStatus("test-chain");
    expect((await getChainByName("test-chain"))!.status).toBe("degraded");

    // Reactivate m2.
    await updateModelStatus("m2", "active", "Back up");
    await recalculateChainStatus("test-chain");
    expect((await getChainByName("test-chain"))!.status).toBe("active");
    expect((await getChainByName("test-chain"))!.status_reason).toBe("All models active");
  });

  it("recalculates correctly when the last active model goes inactive", async () => {
    await insertModel(makeModel({ name: "m1", status: "active" }));
    await insertModel(makeModel({ name: "m2", status: "inactive", status_reason: "Down" }));
    await insertChain(makeChain({ name: "test-chain" }), [
      makeChainModel({ chain_name: "test-chain", position: 0, model_name: "m1" }),
      makeChainModel({ chain_name: "test-chain", position: 1, model_name: "m2" }),
    ]);

    await recalculateChainStatus("test-chain");
    expect((await getChainByName("test-chain"))!.status).toBe("degraded");

    // Deactivate the last active model.
    await updateModelStatus("m1", "inactive", "Gone");
    await recalculateChainStatus("test-chain");
    expect((await getChainByName("test-chain"))!.status).toBe("inactive");
    expect((await getChainByName("test-chain"))!.status_reason).toBe("All models inactive");
  });
});
