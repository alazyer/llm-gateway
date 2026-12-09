/**
 * Phase 5 tests: Copilot proxy registry persistence integration.
 *
 * Tests that `replaceRegistration` and `removeConnection` correctly
 * persist model status to the database when `persistenceEnabled` is true,
 * and that affected chains are recalculated.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import type { CopilotProxyModel } from "@llm-gateway/shared";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

import { openDatabase, closeDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import type { ModelRow, ModelChainRow, ChainModelRow } from "../src/db/types.js";
import {
  getAllModels,
  getModelByName,
  insertModel,
  insertChain,
  getChainByName,
  getModelsByConnection,
  updateModelStatus,
  recalculateChainStatus,
  initRepositoryLogger,
} from "../src/db/repository.js";
import { CopilotProxyConnectionRegistry } from "../src/copilot-proxy/registry.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const copilotModel: CopilotProxyModel = {
  id: "copilot-gpt-4o",
  name: "GPT-4o via Copilot",
  native_id: "gpt-4o",
  source: "copilot-",
  capabilities: {
    supports_streaming: true,
    supports_tools: true,
    supports_usage: true,
    supports_progress: true,
  },
};

const copilotModel2: CopilotProxyModel = {
  id: "copilot-claude-3",
  name: "Claude 3 via Copilot",
  native_id: "claude-3-opus",
  source: "copilot-",
  capabilities: {
    supports_streaming: true,
    supports_tools: false,
    supports_usage: true,
    supports_progress: false,
  },
};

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
    source: overrides.source ?? null,
    source_prefix: overrides.source_prefix ?? null,
    connection_id: overrides.connection_id ?? null,
    status: overrides.status ?? "active",
    status_reason: overrides.status_reason ?? null,
    status_changed_at: overrides.status_changed_at ?? null,
    capabilities_json: overrides.capabilities_json ?? null,
    upstream_surface: overrides.upstream_surface ?? "chat-completions",
    updated_at: overrides.updated_at ?? Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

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

function makeChainModel(overrides: Partial<ChainModelRow> & { chain_name: string; position: number; model_name: string }): ChainModelRow {
  return {
    timeout_ms: overrides.timeout_ms ?? null,
    max_retries: overrides.max_retries ?? null,
    ...overrides,
  };
}

let tempDir: string;

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(tmpdir(), `llm-gateway-persistence-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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
// Phase 5 — replaceRegistration persistence tests
// ---------------------------------------------------------------------------

describe("Phase 5: replaceRegistration persistence", () => {
  it("inserts new models into the database when persistenceEnabled", async () => {
    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });

    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);

    const model = (await getModelByName("copilot-gpt-4o"))!;
    expect(model).not.toBeNull();
    expect(model.source).toBe("copilot-proxy");
    expect(model.source_prefix).toBe("copilot-");
    expect(model.connection_id).toBe("conn-1");
    expect(model.status).toBe("active");
    expect(model.capabilities_json).toContain("supports_streaming");
  });

  it("reactivates existing inactive models on reconnect", async () => {
    // Pre-insert an inactive copilot-proxy model.
    await insertModel(makeModel({
      name: "copilot-gpt-4o",
      source: "copilot-proxy",
      source_prefix: "copilot-",
      connection_id: "conn-old",
      status: "inactive",
      status_reason: "Copilot proxy connection closed",
    }));

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-new");
    await registry.replaceRegistration("conn-new", [copilotModel]);

    const model = (await getModelByName("copilot-gpt-4o"))!;
    expect(model.status).toBe("active");
    expect(model.status_reason).toBe("Copilot proxy reconnected");
    expect(model.connection_id).toBe("conn-new");
    // Should not have created a duplicate.
    expect(await getAllModels()).toHaveLength(1);
  });

  it("updates connection for already-active models", async () => {
    await insertModel(makeModel({
      name: "copilot-gpt-4o",
      source: "copilot-proxy",
      source_prefix: "copilot-",
      connection_id: "conn-old",
      status: "active",
    }));

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-new");
    await registry.replaceRegistration("conn-new", [copilotModel]);

    const model = (await getModelByName("copilot-gpt-4o"))!;
    expect(model.status).toBe("active");
    expect(model.connection_id).toBe("conn-new");
    expect(await getAllModels()).toHaveLength(1);
  });

  it("persists multiple models in one registration", async () => {
    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });

    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel, copilotModel2]);

    const models = await getAllModels();
    expect(models).toHaveLength(2);
    expect(models.map((m) => m.name).sort()).toEqual(["copilot-claude-3", "copilot-gpt-4o"]);
    for (const m of models) {
      expect(m.source).toBe("copilot-proxy");
      expect(m.connection_id).toBe("conn-1");
    }
  });

  it("recalculates chains when models are registered", async () => {
    // Create a chain referencing the copilot model (currently inactive).
    await insertModel(makeModel({
      name: "copilot-gpt-4o",
      source: "copilot-proxy",
      source_prefix: "copilot-",
      status: "inactive",
      status_reason: "Copilot proxy connection closed",
    }));
    await insertModel(makeModel({ name: "static-model", status: "active" }));
    await insertChain(makeChain({ name: "fallback-chain", status: "degraded" }), [
      makeChainModel({ chain_name: "fallback-chain", position: 0, model_name: "copilot-gpt-4o" }),
      makeChainModel({ chain_name: "fallback-chain", position: 1, model_name: "static-model" }),
    ]);

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);

    // Chain should now be active since both models are active.
    const chain = (await getChainByName("fallback-chain"))!;
    expect(chain.status).toBe("active");
  });

  it("does not persist when persistenceEnabled is false", async () => {
    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: false });

    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);

    // No database entries should exist.
    expect(await getModelByName("copilot-gpt-4o")).toBeNull();
  });

  it("does not persist when persistenceEnabled is not specified (default)", async () => {
    const registry = new CopilotProxyConnectionRegistry();

    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);

    expect(await getModelByName("copilot-gpt-4o")).toBeNull();
  });

  it("continues to work even if a model persist fails (error in one model)", async () => {
    // Pre-insert a static model with the same name — will cause a PRIMARY KEY conflict.
    await insertModel(makeModel({
      name: "copilot-gpt-4o",
      source: "static",
      status: "active",
    }));

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-1");

    // This should not throw — the error is caught and logged internally.
    await expect(registry.replaceRegistration("conn-1", [copilotModel])).resolves.not.toThrow();

    // The in-memory registry should still have the model.
    expect(registry.findModel("copilot-gpt-4o")).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Phase 5 — removeConnection persistence tests
// ---------------------------------------------------------------------------

describe("Phase 5: removeConnection persistence", () => {
  it("marks copilot-proxy models as inactive on disconnect", async () => {
    // Pre-insert active copilot-proxy models.
    await insertModel(makeModel({
      name: "copilot-gpt-4o",
      source: "copilot-proxy",
      source_prefix: "copilot-",
      connection_id: "conn-1",
      status: "active",
    }));

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);
    await registry.removeConnection("conn-1");

    const model = (await getModelByName("copilot-gpt-4o"))!;
    expect(model.status).toBe("inactive");
    expect(model.status_reason).toBe("Copilot proxy connection closed");
  });

  it("recalculates affected chains on disconnect", async () => {
    // Set up: active copilot model in a chain.
    await insertModel(makeModel({
      name: "copilot-gpt-4o",
      source: "copilot-proxy",
      source_prefix: "copilot-",
      connection_id: "conn-1",
      status: "active",
    }));
    await insertModel(makeModel({ name: "static-model", status: "active" }));
    await insertChain(makeChain({ name: "fallback-chain", status: "active" }), [
      makeChainModel({ chain_name: "fallback-chain", position: 0, model_name: "copilot-gpt-4o" }),
      makeChainModel({ chain_name: "fallback-chain", position: 1, model_name: "static-model" }),
    ]);

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);
    await registry.removeConnection("conn-1");

    // Chain should now be degraded (one model inactive).
    const chain = (await getChainByName("fallback-chain"))!;
    expect(chain.status).toBe("degraded");
    expect(chain.status_reason).toContain("1 of 2 models inactive");
  });

  it("sets chain to inactive when all models go inactive on disconnect", async () => {
    await insertModel(makeModel({
      name: "copilot-gpt-4o",
      source: "copilot-proxy",
      source_prefix: "copilot-",
      connection_id: "conn-1",
      status: "active",
    }));
    await insertChain(makeChain({ name: "copilot-chain", status: "active" }), [
      makeChainModel({ chain_name: "copilot-chain", position: 0, model_name: "copilot-gpt-4o" }),
    ]);

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);
    await registry.removeConnection("conn-1");

    const chain = (await getChainByName("copilot-chain"))!;
    expect(chain.status).toBe("inactive");
  });

  it("marks multiple models inactive from the same connection", async () => {
    await insertModel(makeModel({
      name: "copilot-gpt-4o",
      source: "copilot-proxy",
      source_prefix: "copilot-",
      connection_id: "conn-1",
      status: "active",
    }));
    await insertModel(makeModel({
      name: "copilot-claude-3",
      source: "copilot-proxy",
      source_prefix: "copilot-",
      connection_id: "conn-1",
      status: "active",
    }));

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel, copilotModel2]);
    await registry.removeConnection("conn-1");

    expect((await getModelByName("copilot-gpt-4o"))!.status).toBe("inactive");
    expect((await getModelByName("copilot-claude-3"))!.status).toBe("inactive");
  });

  it("does not mark static models as inactive on disconnect", async () => {
    // A static model that happens to have the same connection_id should not be affected.
    await insertModel(makeModel({
      name: "static-model",
      source: "static",
      connection_id: "conn-1",
      status: "active",
    }));

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-1");
    await registry.removeConnection("conn-1");

    // The static model should still be active.
    expect((await getModelByName("static-model"))!.status).toBe("active");
  });

  it("does not persist disconnect when persistenceEnabled is false", async () => {
    await insertModel(makeModel({
      name: "copilot-gpt-4o",
      source: "copilot-proxy",
      source_prefix: "copilot-",
      connection_id: "conn-1",
      status: "active",
    }));

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: false });
    registry.addConnection("conn-1");
    await registry.removeConnection("conn-1");

    // The model should still be active in the database.
    expect((await getModelByName("copilot-gpt-4o"))!.status).toBe("active");
  });
});

// ---------------------------------------------------------------------------
// Phase 5 — Reconnect lifecycle test
// ---------------------------------------------------------------------------

describe("Phase 5: Full reconnect lifecycle", () => {
  it("marks models inactive on disconnect, then reactivates on reconnect", async () => {
    // Register a connection.
    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);

    // Verify model is active.
    let model = (await getModelByName("copilot-gpt-4o"))!;
    expect(model.status).toBe("active");
    expect(model.connection_id).toBe("conn-1");

    // Disconnect.
    await registry.removeConnection("conn-1");
    model = (await getModelByName("copilot-gpt-4o"))!;
    expect(model.status).toBe("inactive");
    expect(model.status_reason).toBe("Copilot proxy connection closed");

    // Reconnect with new connection ID.
    registry.addConnection("conn-2");
    await registry.replaceRegistration("conn-2", [copilotModel]);

    model = (await getModelByName("copilot-gpt-4o"))!;
    expect(model.status).toBe("active");
    expect(model.status_reason).toBe("Copilot proxy reconnected");
    expect(model.connection_id).toBe("conn-2");

    // No duplicate rows.
    expect(await getAllModels()).toHaveLength(1);
  });

  it("recalculates chain status through disconnect and reconnect", async () => {
    // Pre-insert both models so the chain's FK constraints are satisfied.
    await insertModel(makeModel({
      name: "copilot-gpt-4o",
      source: "copilot-proxy",
      source_prefix: "copilot-",
      connection_id: "conn-old",
      status: "inactive",
      status_reason: "Previous session ended",
    }));
    await insertModel(makeModel({ name: "static-model", status: "active" }));
    await insertChain(makeChain({ name: "test-chain", status: "degraded" }), [
      makeChainModel({ chain_name: "test-chain", position: 0, model_name: "copilot-gpt-4o" }),
      makeChainModel({ chain_name: "test-chain", position: 1, model_name: "static-model" }),
    ]);

    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });

    // Connect: both models active → chain active.
    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);
    expect((await getChainByName("test-chain"))!.status).toBe("active");

    // Disconnect: one model inactive → chain degraded.
    await registry.removeConnection("conn-1");
    expect((await getChainByName("test-chain"))!.status).toBe("degraded");

    // Reconnect: both models active again → chain active.
    registry.addConnection("conn-2");
    await registry.replaceRegistration("conn-2", [copilotModel]);
    expect((await getChainByName("test-chain"))!.status).toBe("active");
  });

  it("deactivates removed models and recalculates chain when replaceRegistration shrinks model list", async () => {
    const secondModel: CopilotProxyModel = {
      ...copilotModel,
      id: "copilot-claude-sonnet",
      name: "Claude Sonnet",
    };
    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel, secondModel]);

    await insertChain(makeChain({ name: "copilot-chain", status: "active" }), [
      makeChainModel({ chain_name: "copilot-chain", position: 0, model_name: "copilot-gpt-4o" }),
      makeChainModel({ chain_name: "copilot-chain", position: 1, model_name: "copilot-claude-sonnet" }),
    ]);

    // Status update removes copilot-claude-sonnet from conn-1.
    await registry.replaceRegistration("conn-1", [copilotModel]);

    const removed = (await getModelByName("copilot-claude-sonnet"))!;
    expect(removed.status).toBe("inactive");
    expect(removed.status_reason).toBe("Copilot proxy model unregistered");
    expect((await getChainByName("copilot-chain"))!.status).toBe("degraded");
  });

  it("keeps model active on another healthy connection when one connection closes", async () => {
    const registry = new CopilotProxyConnectionRegistry({ persistenceEnabled: true });
    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);
    registry.addConnection("conn-2");
    await registry.replaceRegistration("conn-2", [copilotModel]);

    // conn-2 is the latest connection_id in DB; closing conn-2 should fall back to conn-1 and stay active.
    await registry.removeConnection("conn-2");
    const model = (await getModelByName("copilot-gpt-4o"))!;
    expect(model.status).toBe("active");
    expect(model.connection_id).toBe("conn-1");
  });
});

// ---------------------------------------------------------------------------
// Phase 5 — Status transition logging tests
// ---------------------------------------------------------------------------

describe("Phase 5: Status transition logging", () => {
  it("logs model status transitions via updateModelStatus", async () => {
    const infoSpy = vi.fn();
    const warnSpy = vi.fn();
    const errorSpy = vi.fn();
    const debugSpy = vi.fn();
    initRepositoryLogger({
      info: infoSpy,
      warn: warnSpy,
      error: errorSpy,
      debug: debugSpy,
    });

    await insertModel(makeModel({ name: "test-model", status: "active" }));
    await updateModelStatus("test-model", "inactive", "Testing log");

    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        table: "models",
        key: "test-model",
        from: "active",
        to: "inactive",
      }),
      "DB status transition",
    );
  });

  it("logs chain status transitions via recalculateChainStatus", async () => {
    const infoSpy = vi.fn();
    const warnSpy = vi.fn();
    const errorSpy = vi.fn();
    const debugSpy = vi.fn();
    initRepositoryLogger({
      info: infoSpy,
      warn: warnSpy,
      error: errorSpy,
      debug: debugSpy,
    });

    await insertModel(makeModel({ name: "m1", status: "active" }));
    await insertModel(makeModel({ name: "m2", status: "inactive", status_reason: "Down" }));
    await insertChain(makeChain({ name: "test-chain", status: "active" }), [
      makeChainModel({ chain_name: "test-chain", position: 0, model_name: "m1" }),
      makeChainModel({ chain_name: "test-chain", position: 1, model_name: "m2" }),
    ]);

    await recalculateChainStatus("test-chain");

    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        table: "model_chains",
        key: "test-chain",
        from: "active",
        to: "degraded",
      }),
      "DB status transition",
    );
  });
});
