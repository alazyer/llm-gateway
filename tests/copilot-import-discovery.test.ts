import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import { type AppConfig, type GatewayModelConfig } from "../src/config.js";

function makeModel(overrides: Partial<GatewayModelConfig> = {}): GatewayModelConfig {
  return {
    name: "glm-5.1",
    upstreamModel: "glm-5.1",
    baseUrl: "https://provider.example/v1",
    apiKey: "secret-key",
    apiKeyEnv: "API_KEY",
    ownedBy: "zhipu",
    created: 1_718_000_000,
    supportsTools: true,
    supportsStreaming: true,
    inputModalities: ["text"],
    outputModalities: ["text"],
    unknownFieldMode: "warn",
    unknownFieldWindowRequests: 100,
    maxInputTokens: null,
    status: "active",
    statusReason: "Loaded from config",
    statusChangedAt: 1_718_000_000,
    ...overrides,
  };
}

function makeConfig(models: GatewayModelConfig[], overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: "127.0.0.1",
    port: 3001,
    logLevel: "silent",
    upstreamBaseUrl: models[0]?.baseUrl ?? "https://provider.example/v1",
    requestTimeoutMs: 30000,
    maxRetries: 0,
    maxBodySizeKb: 1024,
    healthProbeEnabled: false,
    workspace: { enabled: false },
    models,
    modelChains: [],
    ...overrides,
  };
}

describe("GET /v1/copilot-import/models", () => {
  it("returns active models in the expected JSON shape", async () => {
    const modelA = makeModel({ name: "glm-5.1" });
    const modelB = makeModel({ name: "gpt-5" });
    const config = makeConfig([modelA, modelB], {
      copilotImport: { enabled: true, modelFilter: {} },
      gatewayAuthToken: "secret",
    });

    const app = createApp({ config, fetchFn: vi.fn() as typeof fetch });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/copilot-import/models",
        headers: { authorization: "Bearer secret" },
      });

      expect(response.statusCode).toBe(200);
      const data = response.json();
      expect(data.models).toHaveLength(2);
      expect(data.models[0]).toMatchObject({
        id: "glm-5.1",
        name: "glm-5.1",
        supports_streaming: true,
        supports_tools: true,
        input_modalities: ["text"],
      });
      expect(data.models[1]).toMatchObject({
        id: "gpt-5",
        name: "gpt-5",
      });
    } finally {
      await app.close();
    }
  });

  it("excludes inactive models", async () => {
    const modelA = makeModel({ name: "glm-5.1", status: "active" });
    const modelB = makeModel({ name: "gpt-5", status: "inactive" });
    const config = makeConfig([modelA, modelB], {
      copilotImport: { enabled: true, modelFilter: {} },
      gatewayAuthToken: "secret",
    });

    const app = createApp({ config, fetchFn: vi.fn() as typeof fetch });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/copilot-import/models",
        headers: { authorization: "Bearer secret" },
      });

      expect(response.statusCode).toBe(200);
      const data = response.json();
      const ids = data.models.map((m: { id: string }) => m.id);
      expect(ids).toEqual(["glm-5.1"]);
    } finally {
      await app.close();
    }
  });

  it("excludes export-prefixed models", async () => {
    const modelA = makeModel({ name: "glm-5.1" });
    const modelB = makeModel({ name: "copilot-gpt-5" });
    const config = makeConfig([modelA, modelB], {
      copilotImport: { enabled: true, modelFilter: {} },
      copilotProxy: {
        enabled: true,
        requireTokenAuth: true,
        tokenTtlSeconds: 86400,
        heartbeatIntervalMs: 30000,
        heartbeatTimeoutMs: 10000,
        maxInflightPerConnection: 4,
        allowedPrefixes: ["copilot-"],
      },
      gatewayAuthToken: "secret",
    });

    const app = createApp({ config, fetchFn: vi.fn() as typeof fetch });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/copilot-import/models",
        headers: { authorization: "Bearer secret" },
      });

      expect(response.statusCode).toBe(200);
      const data = response.json();
      const ids = data.models.map((m: { id: string }) => m.id);
      expect(ids).toEqual(["glm-5.1"]);
    } finally {
      await app.close();
    }
  });

  it("applies include filter", async () => {
    const modelA = makeModel({ name: "glm-5.1" });
    const modelB = makeModel({ name: "gpt-5" });
    const config = makeConfig([modelA, modelB], {
      copilotImport: { enabled: true, modelFilter: { include: ["glm-5.1"] } },
      gatewayAuthToken: "secret",
    });

    const app = createApp({ config, fetchFn: vi.fn() as typeof fetch });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/copilot-import/models",
        headers: { authorization: "Bearer secret" },
      });

      expect(response.statusCode).toBe(200);
      const data = response.json();
      const ids = data.models.map((m: { id: string }) => m.id);
      expect(ids).toEqual(["glm-5.1"]);
    } finally {
      await app.close();
    }
  });

  it("applies exclude filter with glob pattern", async () => {
    const modelA = makeModel({ name: "glm-5.1" });
    const modelB = makeModel({ name: "gpt-5" });
    const config = makeConfig([modelA, modelB], {
      copilotImport: { enabled: true, modelFilter: { exclude: ["gpt-*"] } },
      gatewayAuthToken: "secret",
    });

    const app = createApp({ config, fetchFn: vi.fn() as typeof fetch });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/copilot-import/models",
        headers: { authorization: "Bearer secret" },
      });

      expect(response.statusCode).toBe(200);
      const data = response.json();
      const ids = data.models.map((m: { id: string }) => m.id);
      expect(ids).toEqual(["glm-5.1"]);
    } finally {
      await app.close();
    }
  });

  it("returns 401 without valid auth token", async () => {
    const model = makeModel({ name: "glm-5.1" });
    const config = makeConfig([model], {
      copilotImport: { enabled: true, modelFilter: {} },
      gatewayAuthToken: "secret",
    });

    const app = createApp({ config, fetchFn: vi.fn() as typeof fetch });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/copilot-import/models",
      });

      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("returns 404 when copilot_import is disabled", async () => {
    const model = makeModel({ name: "glm-5.1" });
    const config = makeConfig([model], {
      copilotImport: { enabled: false, modelFilter: {} },
      gatewayAuthToken: "secret",
    });

    const app = createApp({ config, fetchFn: vi.fn() as typeof fetch });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/copilot-import/models",
        headers: { authorization: "Bearer secret" },
      });

      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("surfaces max_input_tokens when a model declares a context window", async () => {
    const model = makeModel({ name: "glm-5.1", maxInputTokens: 131_072 });
    const config = makeConfig([model], {
      copilotImport: { enabled: true, modelFilter: {} },
      gatewayAuthToken: "secret",
    });

    const app = createApp({ config, fetchFn: vi.fn() as typeof fetch });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/copilot-import/models",
        headers: { authorization: "Bearer secret" },
      });

      expect(response.statusCode).toBe(200);
      const data = response.json();
      expect(data.models[0]).toMatchObject({ id: "glm-5.1", max_input_tokens: 131_072 });
    } finally {
      await app.close();
    }
  });

  it("omits max_input_tokens when the context window is unknown", async () => {
    // null = "where available" is not satisfied; the extension applies its own default.
    const model = makeModel({ name: "glm-5.1", maxInputTokens: null });
    const config = makeConfig([model], {
      copilotImport: { enabled: true, modelFilter: {} },
      gatewayAuthToken: "secret",
    });

    const app = createApp({ config, fetchFn: vi.fn() as typeof fetch });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/copilot-import/models",
        headers: { authorization: "Bearer secret" },
      });

      expect(response.statusCode).toBe(200);
      const data = response.json();
      expect(data.models[0].id).toBe("glm-5.1");
      expect(data.models[0]).not.toHaveProperty("max_input_tokens");
    } finally {
      await app.close();
    }
  });
});
