import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

import { loadConfig, loadConfigForRuntime } from "../src/config.js";

describe("loadConfig", () => {
  it("loads a multi-provider YAML catalog and resolves api_key_env references", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "llm-gateway-config-"));
    const configPath = join(tempDir, "gateway.config.yaml");

    writeFileSync(
      configPath,
      `default_model: glm-5.1
models:
  - name: glm-5.1
    base_url: https://provider-a.example/v1
    api_key_env: GLM_API_KEY
    owned_by: zhipu
  - name: coder-alias
    upstream_model: provider-internal-coder
    base_url: https://provider-b.example/v1
    api_key_env: CODER_API_KEY
    owned_by: custom-provider
`,
      "utf8",
    );

    try {
      const config = loadConfig({
        HOST: "127.0.0.1",
        PORT: "4000",
        GATEWAY_CONFIG_PATH: configPath,
        GLM_API_KEY: "api-key-a",
        CODER_API_KEY: "api-key-b",
      });

      expect(config.host).toBe("127.0.0.1");
      expect(config.port).toBe(4000);
      expect(config.logLevel).toBe("info");
      expect(config.defaultModel).toBe("glm-5.1");
      expect(config.upstreamBaseUrl).toBe("https://provider-a.example/v1");
      expect(config.workspace.storageBackend).toBe("memory");
      expect(loadConfig({
        GATEWAY_CONFIG_PATH: configPath,
        GLM_API_KEY: "api-key-a",
        CODER_API_KEY: "api-key-b",
        WORKSPACE_STORAGE_BACKEND: "db",
      }).workspace.storageBackend).toBe("db");
      expect(config.models).toMatchObject([
        {
          name: "glm-5.1",
          upstreamModel: "glm-5.1",
          baseUrl: "https://provider-a.example/v1",
          apiKey: "api-key-a",
          ownedBy: "zhipu",
          supportsTools: true,
supportsStreaming: true,
inputModalities: ["text"],
outputModalities: ["text"],
          unknownFieldMode: "warn",
        },
        {
          name: "coder-alias",
          upstreamModel: "provider-internal-coder",
          baseUrl: "https://provider-b.example/v1",
          apiKey: "api-key-b",
          ownedBy: "custom-provider",
          supportsTools: true,
supportsStreaming: true,
inputModalities: ["text"],
outputModalities: ["text"],
          unknownFieldMode: "warn",
        },
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("requires GATEWAY_CONFIG_PATH and no longer uses legacy upstream env vars", () => {
    expect(() =>
      loadConfig({
        HOST: "127.0.0.1",
        PORT: "4000",
        UPSTREAM_BASE_URL: "https://provider.example/v1",
        UPSTREAM_API_KEY: "legacy-secret",
        UPSTREAM_MODEL: "glm-5.1",
      }),
    ).toThrowError();
  });

  it("rejects inline api_key values in the YAML catalog", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "llm-gateway-config-"));
    const configPath = join(tempDir, "gateway.config.yaml");

    writeFileSync(
      configPath,
      `models:
  - name: glm-5.1
    base_url: https://provider-a.example/v1
    api_key: hardcoded-secret
    owned_by: zhipu
`,
      "utf8",
    );

    try {
      expect(() =>
        loadConfig({
          HOST: "127.0.0.1",
          PORT: "4000",
          GATEWAY_CONFIG_PATH: configPath,
        }),
      ).toThrowError(/Inline api_key values are not supported/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid unknown_field_mode enum values", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "llm-gateway-config-"));
    const configPath = join(tempDir, "gateway.config.yaml");

    writeFileSync(
      configPath,
      `models:
  - name: glm-5.1
    base_url: https://provider-a.example/v1
    api_key_env: GLM_API_KEY
    unknown_field_mode: strict
`,
      "utf8",
    );

    try {
      expect(() =>
        loadConfig({
          HOST: "127.0.0.1",
          PORT: "4000",
          GATEWAY_CONFIG_PATH: configPath,
          GLM_API_KEY: "api-key-a",
        }),
      ).toThrowError();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reads max_input_tokens from the YAML catalog (null when omitted)", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "llm-gateway-config-"));
    const configPath = join(tempDir, "gateway.config.yaml");

    writeFileSync(
      configPath,
      `models:
  - name: glm-5.1
    base_url: https://provider-a.example/v1
    api_key_env: GLM_API_KEY
    owned_by: zhipu
    max_input_tokens: 131072
  - name: gpt-5
    base_url: https://provider-b.example/v1
    api_key_env: GPT_API_KEY
    owned_by: custom-provider
`,
      "utf8",
    );

    try {
      const config = loadConfig({
        HOST: "127.0.0.1",
        PORT: "4000",
        GATEWAY_CONFIG_PATH: configPath,
        GLM_API_KEY: "api-key-a",
        GPT_API_KEY: "api-key-b",
      });

      expect(config.models[0]?.maxInputTokens).toBe(131_072);
      // Omitted in YAML → null (unknown), not a fake default.
      expect(config.models[1]?.maxInputTokens).toBeNull();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("defaults copilot_import_enabled to false and model_filter to empty", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "llm-gateway-config-"));
    const configPath = join(tempDir, "gateway.config.yaml");

    writeFileSync(
      configPath,
      `models:
  - name: glm-5.1
    base_url: https://provider-a.example/v1
    api_key_env: GLM_API_KEY
`,
      "utf8",
    );

    try {
      const config = loadConfig({
        HOST: "127.0.0.1",
        PORT: "4000",
        GATEWAY_CONFIG_PATH: configPath,
        GLM_API_KEY: "api-key-a",
      });

      expect(config.copilotImport).toEqual({
        enabled: false,
        modelFilter: {},
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("loads copilot_import_enabled and model_filter from YAML", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "llm-gateway-config-"));
    const configPath = join(tempDir, "gateway.config.yaml");

    writeFileSync(
      configPath,
      `models:
  - name: glm-5.1
    base_url: https://provider-a.example/v1
    api_key_env: GLM_API_KEY
copilot_import_enabled: true
copilot_import_model_filter:
  include:
    - glm-5.1
  exclude:
    - copilot-*
`,
      "utf8",
    );

    try {
      const config = loadConfig({
        HOST: "127.0.0.1",
        PORT: "4000",
        GATEWAY_CONFIG_PATH: configPath,
        GLM_API_KEY: "api-key-a",
      });

      expect(config.copilotImport).toEqual({
        enabled: true,
        modelFilter: {
          include: ["glm-5.1"],
          exclude: ["copilot-*"],
        },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("loadConfigForRuntime", () => {
  it("validates the workspace storage backend and defaults to memory", () => {
    expect(loadConfigForRuntime({}).config.workspace.storageBackend).toBe("memory");
    expect(loadConfigForRuntime({ WORKSPACE_STORAGE_BACKEND: "db" }).config.workspace.storageBackend).toBe("db");
    expect(() => loadConfigForRuntime({ WORKSPACE_STORAGE_BACKEND: "invalid" })).toThrow();
  });

  it("loads the separate admin credential and rejects an empty value", () => {
    expect(loadConfigForRuntime({ ADMIN_AUTH_TOKEN: "admin-secret" }).config.adminAuthToken).toBe("admin-secret");
    expect(loadConfigForRuntime({}).config.adminAuthToken).toBeUndefined();
    expect(() => loadConfigForRuntime({ ADMIN_AUTH_TOKEN: "  " })).toThrow();
  });
  it("reads copilot_import_enabled from YAML (not stubbed to the disabled default)", () => {
    // Regression: copilotImport is yaml-only (not DB-backed, no env override).
    // loadConfigForRuntime previously hardcoded DEFAULT_COPILOT_IMPORT_CONFIG
    // (enabled: false), so `copilot_import_enabled: true` in gateway.yaml never
    // reached app.ts route registration and GET /v1/copilot-import/models 404'd.
    const tempDir = mkdtempSync(join(tmpdir(), "llm-gateway-runtime-"));
    const configPath = join(tempDir, "gateway.config.yaml");

    writeFileSync(
      configPath,
      `copilot_import_enabled: true
copilot_import_model_filter:
  include:
    - glm-*
  exclude:
    - copilot-*
`,
      "utf8",
    );

    try {
      const { config } = loadConfigForRuntime({
        HOST: "127.0.0.1",
        PORT: "4000",
        GATEWAY_CONFIG_PATH: configPath,
      });

      expect(config.copilotImport).toEqual({
        enabled: true,
        modelFilter: {
          include: ["glm-*"],
          exclude: ["copilot-*"],
        },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to the disabled default when no GATEWAY_CONFIG_PATH is set", () => {
    const { config } = loadConfigForRuntime({
      HOST: "127.0.0.1",
      PORT: "4000",
    });

    expect(config.copilotImport).toEqual({
      enabled: false,
      modelFilter: {},
    });
  });

  it("deferred model/chain loading to the runtime DB fallback", () => {
    // Models + chains are DB-authoritative at runtime; loadConfigForRuntime must
    // leave them empty so applyDatabaseFallbackConfig can populate them, rather
    // than eagerly loading (and failing on) a model-less YAML catalog.
    const { config, sourcePresence } = loadConfigForRuntime({
      HOST: "127.0.0.1",
      PORT: "4000",
    });

    expect(config.models).toEqual([]);
    expect(config.modelChains).toEqual([]);
    expect(sourcePresence.missingModels).toBe(true);
    expect(sourcePresence.missingModelChains).toBe(true);
  });

  it("UPSTREAM_KEEPALIVE_MAX_CONNECTIONS=0 opts out of pooling (env route reachable)", () => {
    // Regression: the schema previously used `.positive()`, which rejects 0, so
    // the documented `=0` opt-out threw at config load before the env value ever
    // reached createUpstreamFetch. `=0` must resolve to 0 (the agent-level opt-out
    // in http-agent.ts then falls back to the global fetch). `.min(0)` permits it.
    const { config } = loadConfigForRuntime({
      HOST: "127.0.0.1",
      PORT: "4000",
      UPSTREAM_KEEPALIVE_MAX_CONNECTIONS: "0",
    });

    expect(config.upstreamKeepaliveMaxConnections).toBe(0);
  });
});
