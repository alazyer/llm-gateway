import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

import { createApp } from "../src/app.js";
import { loadConfigForRuntime, type AppConfig } from "../src/config.js";
import { openDatabase, closeDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import type { ModelRow, GatewayConfigRow } from "../src/db/types.js";
import { insertModel, insertGatewayConfig } from "../src/db/repository.js";
import { applyDatabaseFallbackConfig } from "../src/runtime-config.js";

// ---------------------------------------------------------------------------
// Fail-closed admin guard + Zod body validation (auth-hardening)
// ---------------------------------------------------------------------------

const GATEWAY_AUTH_TOKEN = "test-admin-token";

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
    source: overrides.source ?? "static",
    source_prefix: overrides.source_prefix ?? null,
    connection_id: overrides.connection_id ?? null,
    status: overrides.status ?? "active",
    status_reason: overrides.status_reason ?? "Seeded",
    status_changed_at: overrides.status_changed_at ?? now,
    capabilities_json: overrides.capabilities_json ?? null,
    upstream_surface: overrides.upstream_surface ?? "chat-completions",
    updated_at: overrides.updated_at ?? now,
    ...overrides,
  };
}

function makeGatewayConfig(overrides?: Partial<GatewayConfigRow>): GatewayConfigRow {
  return {
    id: 1,
    default_model: overrides?.default_model ?? "glm-5",
    request_timeout_ms: overrides?.request_timeout_ms ?? 30000,
    max_retries: overrides?.max_retries ?? 0,
    max_body_size_kb: overrides?.max_body_size_kb ?? 1024,
    gateway_auth_token_env: overrides?.gateway_auth_token_env ?? "GW_AUTH_TOKEN",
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

function baseConfig(token: string | undefined): AppConfig {
  return {
    host: "127.0.0.1",
    port: 3001,
    logLevel: "silent",
    upstreamBaseUrl: "https://provider.example/v1",
    defaultModel: "glm-5",
    requestTimeoutMs: 30000,
    maxRetries: 0,
    maxBodySizeKb: 1024,
    healthProbeEnabled: false,
    workspace: { enabled: false },
    ...(token ? { gatewayAuthToken: token } : {}),
    models: [
      {
        name: "glm-5",
        upstreamModel: "glm-5",
        baseUrl: "https://provider.example/v1",
        apiKey: "secret-key",
        apiKeyEnv: "GLM5_API_KEY",
        ownedBy: "zhipu",
        created: 1_718_000_000,
        supportsTools: true,
        supportsStreaming: true,
        inputModalities: ["text"],
        outputModalities: ["text"],
        unknownFieldMode: "warn",
        unknownFieldWindowRequests: 100,
        status: "active",
        statusReason: "Seeded",
        statusChangedAt: 1_718_000_000,
      },
    ],
  };
}

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(tmpdir(), `llm-gateway-admin-hardening-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(db, allMigrations);
  await insertModel(makeModel({ name: "glm-5", status: "active" }));
  await insertGatewayConfig(makeGatewayConfig({ default_model: "glm-5" }));
});

afterEach(async () => {
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("Admin fail-closed guard — 401 when no gateway token configured", () => {
  // No gatewayAuthToken configured → every /admin/* request (any method,
  // GET reads included) returns 401 (authenticate; none configured).
  const ADMIN_GET_ROUTES: Array<{ label: string; url: string }> = [
    { label: "GET /admin/models", url: "/admin/models" },
    { label: "GET /admin/models/:name", url: "/admin/models/glm-5" },
    { label: "GET /admin/chains", url: "/admin/chains" },
    { label: "GET /admin/chains/:name", url: "/admin/chains/anything" },
    { label: "GET /admin/status", url: "/admin/status" },
    { label: "GET /admin/database", url: "/admin/database" },
  ];

  for (const route of ADMIN_GET_ROUTES) {
    it(`returns 401 for ${route.label} when no token is configured`, async () => {
      const app = createApp({ config: baseConfig(undefined) });
      try {
        const response = await app.inject({ method: "GET", url: route.url });
        expect(response.statusCode).toBe(401);
        expect(response.json().error.type).toBe("authentication_error");
      } finally {
        await app.close();
      }
    });
  }

  it("returns 401 for a POST mutation when no token is configured", async () => {
    const app = createApp({ config: baseConfig(undefined) });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/admin/models",
        payload: { name: "x", upstream_model: "x", base_url: "https://api.example.com", api_key_env: "KEY" },
      });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("returns 401 even when a caller presents a token but none is configured", async () => {
    // No token configured means there is no valid token to match — even a
    // presented token must not unlock admin (401, not 403).
    const app = createApp({ config: baseConfig(undefined) });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/admin/models",
        headers: { "x-api-key": "some-token" },
      });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe("Admin fail-closed guard — 403 when token configured but caller wrong/missing", () => {
  it("returns 403 for a missing token when a token IS configured", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const response = await app.inject({ method: "GET", url: "/admin/models" });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.type).toBe("authentication_error");
    } finally {
      await app.close();
    }
  });

  it("returns 403 for a wrong token when a token IS configured", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/admin/models",
        headers: { "x-api-key": "wrong-token" },
      });
      expect(response.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("returns 403 for a wrong-length token (does not throw)", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/admin/models",
        headers: { "x-api-key": "short" },
      });
      expect(response.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});

describe("Admin fail-closed guard — valid token reaches the handler", () => {
  it("returns 200 for GET /admin/models with a valid x-api-key", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/admin/models",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
      });

      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("returns 200 for GET /admin/models with a valid Bearer token", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/admin/models",
        headers: { authorization: `Bearer ${GATEWAY_AUTH_TOKEN}` },
      });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("returns 200 for GET /admin/status and GET /admin/database with a valid token", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const status = await app.inject({
        method: "GET",
        url: "/admin/status",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
      });
      const db = await app.inject({
        method: "GET",
        url: "/admin/database",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
      });
      expect(status.statusCode).toBe(200);
      expect(db.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe("separate admin credential", () => {
  for (const workspaceEnabled of [false, true]) {
    it(`separates admin and inference access with workspace ${workspaceEnabled ? "enabled" : "disabled"}`, async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        id: "completion", object: "chat.completion", created: 1, model: "glm-5",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      }), { status: 200, headers: { "content-type": "application/json" } }));
      const app = createApp({
        config: {
          ...baseConfig("data-secret"),
          adminAuthToken: "admin-secret",
          workspace: { enabled: workspaceEnabled },
        },
        fetchFn: fetchMock as typeof fetch,
      });
      try {
        for (const method of ["GET", "POST"] as const) {
          const denied = await app.inject({
            method, url: "/admin/models",
            headers: { authorization: "Bearer data-secret" },
          });
          expect(denied.statusCode).toBe(403);
        }
        expect((await app.inject({
          method: "GET", url: "/admin/models",
          headers: { authorization: "Bearer admin-secret" },
        })).statusCode).toBe(200);
        expect((await app.inject({
          method: "POST", url: "/admin/models", payload: {},
          headers: { authorization: "Bearer admin-secret" },
        })).statusCode).toBe(400);
        if (workspaceEnabled) {
          expect((await app.inject({
            method: "GET", url: "/admin/workspaces",
            headers: { authorization: "Bearer admin-secret" },
          })).statusCode).toBe(200);
        }
        expect((await app.inject({
          method: "POST", url: "/v1/responses", payload: { input: "hi" },
          headers: { "x-api-key": "admin-secret" },
        })).statusCode).toBe(401);
        expect((await app.inject({
          method: "POST", url: "/v1/responses", payload: { input: "hi" },
          headers: { "x-api-key": "data-secret" },
        })).statusCode).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    });
  }

  it("supports an admin token without opening admin access to anonymous callers", async () => {
    const app = createApp({ config: { ...baseConfig(undefined), adminAuthToken: "admin-secret" } });
    try {
      expect((await app.inject({ method: "GET", url: "/admin/models" })).statusCode).toBe(403);
      expect((await app.inject({
        method: "GET", url: "/admin/models", headers: { "x-api-key": "admin-secret" },
      })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("preserves the separate credential through the database-backed startup path", async () => {
    const env = Object.fromEntries([
      ["ADMIN_AUTH_TOKEN", "admin-secret"],
      ["GW_AUTH_TOKEN", "data-secret"],
      ["API_KEY", "upstream-secret"],
    ]);
    const loaded = loadConfigForRuntime(env);
    const config = await applyDatabaseFallbackConfig(loaded.config, loaded.sourcePresence, env);
    const app = createApp({ config });
    try {
      expect((await app.inject({
        method: "GET", url: "/admin/models", headers: { "x-api-key": "admin-secret" },
      })).statusCode).toBe(200);
      expect((await app.inject({
        method: "GET", url: "/admin/models", headers: { "x-api-key": "data-secret" },
      })).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("rejects identical configured admin and gateway credentials", () => {
    expect(() => createApp({
      config: { ...baseConfig("same-secret"), adminAuthToken: "same-secret" },
    })).toThrow("ADMIN_AUTH_TOKEN must differ");
  });
});

describe("Admin mutation body validation (Zod)", () => {
  it("POST /admin/models returns 400 for a body missing required fields", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/admin/models",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
        payload: { name: "incomplete" }, // missing upstream_model, base_url, api_key_env
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.type).toBe("invalid_request_error");
    } finally {
      await app.close();
    }
  });

  it("POST /admin/models returns 400 for a malformed field type", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/admin/models",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
        payload: {
          name: "bad-model",
          upstream_model: "bad-model",
          base_url: "https://api.example.com",
          api_key_env: "KEY",
          unknown_field_window_requests: "not-a-number", // wrong type
        },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("POST /admin/chains returns 400 for a body with empty models array", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/admin/chains",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
        payload: { name: "empty-chain", models: [] },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("PATCH /admin/database returns 400 for a malformed body field type", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const response = await app.inject({
        method: "PATCH",
        url: "/admin/database",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
        payload: { max_retries: "not-a-number" },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("POST /admin/models with a valid body and token is accepted (201)", async () => {
    const app = createApp({ config: baseConfig(GATEWAY_AUTH_TOKEN) });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/admin/models",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
        payload: {
          name: "new-model",
          upstream_model: "new-model",
          base_url: "https://api.example.com",
          api_key_env: "NEW_KEY",
        },
      });
      expect(response.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });
});
