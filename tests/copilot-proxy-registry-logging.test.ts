import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import type { CopilotProxyModel } from "@llm-gateway/shared";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

import { openDatabase, closeDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import type { ModelRow } from "../src/db/types.js";
import { insertModel, getModelsByConnection } from "../src/db/repository.js";
import { CopilotProxyConnectionRegistry } from "../src/copilot-proxy/registry.js";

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

function makeMockLogger(): FastifyBaseLogger & { error: ReturnType<typeof vi.fn> } {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => makeMockLogger()),
    level: "info",
    silent: vi.fn(),
  } as unknown as FastifyBaseLogger & { error: ReturnType<typeof vi.fn> };
}

let tempDir: string;

beforeEach(async () => {
  closeDatabase();
  tempDir = join(tmpdir(), `llm-gateway-logging-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(db, allMigrations);
});

afterEach(() => {
  closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("CopilotProxyConnectionRegistry structured logging", () => {
  it("logs persistence errors via Fastify logger (S4)", async () => {
    const logger = makeMockLogger();
    const registry = new CopilotProxyConnectionRegistry({
      persistenceEnabled: true,
      logger,
    });

    registry.addConnection("conn-1");

    await insertModel(
      makeModel({
        name: "copilot-gpt-4o",
        source: "static",
        status: "active",
      }),
    );

    await expect(registry.replaceRegistration("conn-1", [copilotModel])).resolves.not.toThrow();

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: "copilot-gpt-4o",
        error: expect.any(String),
      }),
      "Failed to persist model registration",
    );
  });

  it("logs disconnect persistence errors via Fastify logger (S6)", async () => {
    const logger = makeMockLogger();
    const registry = new CopilotProxyConnectionRegistry({
      persistenceEnabled: true,
      logger,
    });

    registry.addConnection("conn-1");
    await registry.replaceRegistration("conn-1", [copilotModel]);

    expect((await getModelsByConnection("conn-1")).length).toBeGreaterThan(0);

    closeDatabase();

    await expect(registry.removeConnection("conn-1")).resolves.not.toThrow();

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "conn-1",
        error: expect.any(String),
      }),
      "Failed to persist disconnect",
    );
  });

  it("falls back to console.error when no logger is provided (S5)", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const registry = new CopilotProxyConnectionRegistry({
      persistenceEnabled: true,
    });

    registry.addConnection("conn-1");

    await insertModel(
      makeModel({
        name: "copilot-gpt-4o",
        source: "static",
        status: "active",
      }),
    );

    await expect(registry.replaceRegistration("conn-1", [copilotModel])).resolves.not.toThrow();

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[registry] Failed to persist model registration for copilot-gpt-4o"),
    );

    consoleErrorSpy.mockRestore();
  });
});
