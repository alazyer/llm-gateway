/**
 * Integration tests: admin writes refresh the in-memory AppConfig so that
 * `/v1/models` (discovery) and routing reflect edits WITHOUT a server restart.
 *
 * This covers the staleness gap where `/admin/models` reads live from the DB but
 * `/v1/models` reads from the cached AppConfig built at startup. The app is
 * booted via the realistic path (applyDatabaseFallbackConfig → createApp), so
 * `config.models` is DB-sourced, then admin writes call refreshRuntimeModels
 * on the shared config reference.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { applyDatabaseFallbackConfig, initRuntimeConfigLogger, refreshGatewaySettings } from "../src/runtime-config.js";
import { collectMetrics } from "../src/metrics/collector.js";
import { closeDatabase, openDatabase, getDatabase } from "../src/db/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { seedFromConfig } from "../src/db/seed.js";
import { getCircuitBreaker, resetCircuitBreakers } from "../src/upstream/circuit-breaker.js";
import type { ModelIdentity } from "../src/upstream/circuit-breaker.js";
import { getGatewayConfig, updateGatewayConfig } from "../src/db/repository.js";

const GATEWAY_AUTH_TOKEN = "test-refresh-token";
const BASE_ENV = {
  GATEWAY_AUTH_TOKEN,
  API_KEY: "secret-key",
} as NodeJS.ProcessEnv;

let tempDir = "";

function baseConfig(): AppConfig {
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
    rateLimitRpm: 0,
    circuitBreakerFailureThreshold: 5,
    circuitBreakerCooldownMs: 30000,
    rateLimitMapMaxEntries: 10000,
    healthProbeQuorum: "all",
    gatewayAuthToken: GATEWAY_AUTH_TOKEN,
    // Empty: the DB is the source of truth (mirrors server.ts using DB fallback).
    models: [],
    modelChains: [],
  };
}

async function bootApp() {
  // Mirror server.ts: DB-sourced config via the fallback builder, so the app's
  // shared config reference reflects DB state and refreshRuntimeModels can
  // mutate it on admin writes.
  openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(getDatabase(), allMigrations);
  await seedFromConfig({
    ...baseConfig(),
    models: [
      {
        name: "glm-5",
        upstreamModel: "glm-5",
        baseUrl: "https://provider.example/v1",
        apiKey: "secret-key",
        apiKeyEnv: "API_KEY",
        ownedBy: "llm-gateway",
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
        upstreamSurface: "chat-completions",
      },
    ],
  });
  const config = await applyDatabaseFallbackConfig(baseConfig(), { missingModels: false, missingModelChains: false }, BASE_ENV);
  return createApp({ config, fetchFn: vi.fn() as typeof fetch });
}

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(tmpdir(), `llm-gateway-refresh-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
});

afterEach(async () => {
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

async function listDiscoveryIds(app: ReturnType<typeof createApp>): Promise<string[]> {
  const res = await app.inject({ method: "GET", url: "/v1/models" });
  expect(res.statusCode).toBe(200);
  const data = res.json() as { data: { id: string }[] };
  return data.data.map((m) => m.id);
}

/** PATCH /admin/database with the given partial body, returning the response. */
async function patchDatabase(
  app: ReturnType<typeof createApp>,
  payload: Record<string, unknown>,
): Promise<{ statusCode: number; json: () => Record<string, unknown> }> {
  const res = await app.inject({
    method: "PATCH",
    url: "/admin/database",
    headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
    payload,
  });
  return { statusCode: res.statusCode, json: () => res.json() as Record<string, unknown> };
}

const ADMIN_HEADERS = { "x-api-key": GATEWAY_AUTH_TOKEN };

describe("Admin write → /v1/models refresh (no restart)", () => {
  it("a newly created model appears in discovery immediately", async () => {
    const app = await bootApp();
    try {
      expect(await listDiscoveryIds(app)).toEqual(["glm-5"]);

      const created = await app.inject({
        method: "POST",
        url: "/admin/models",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
        payload: {
          name: "vision-new",
          upstream_model: "vision-new",
          base_url: "https://provider.example/v1",
          api_key_env: "API_KEY",
          input_modalities: ["text", "image"],
        },
      });
      expect(created.statusCode).toBe(201);

      const ids = await listDiscoveryIds(app);
      expect(ids).toContain("vision-new");

      // And its modalities are surfaced from the refreshed config.
      const res = await app.inject({ method: "GET", url: "/v1/models" });
      const record = res.json().data.find((m: { id: string }) => m.id === "vision-new");
      expect(record.capabilities.input_modalities).toEqual(["text", "image"]);
    } finally {
      await app.close();
    }
  });

  it("an updated model's modalities propagate to discovery", async () => {
    const app = await bootApp();
    try {
      await app.inject({
        method: "POST",
        url: "/admin/models",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
        payload: {
          name: "evolving",
          upstream_model: "evolving",
          base_url: "https://provider.example/v1",
          api_key_env: "API_KEY",
        },
      });

      // Before: text-only.
      let res = await app.inject({ method: "GET", url: "/v1/models" });
      let record = res.json().data.find((m: { id: string }) => m.id === "evolving");
      expect(record.capabilities.input_modalities).toEqual(["text"]);

      await app.inject({
        method: "PUT",
        url: "/admin/models/evolving",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
        payload: { input_modalities: ["text", "image", "audio"] },
      });

      // After: refreshed config reflects the new modalities.
      res = await app.inject({ method: "GET", url: "/v1/models" });
      record = res.json().data.find((m: { id: string }) => m.id === "evolving");
      expect(record.capabilities.input_modalities).toEqual(["text", "image", "audio"]);
    } finally {
      await app.close();
    }
  });

  it("a deleted model disappears from discovery", async () => {
    const app = await bootApp();
    try {
      await app.inject({
        method: "POST",
        url: "/admin/models",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
        payload: {
          name: "ephemeral",
          upstream_model: "ephemeral",
          base_url: "https://provider.example/v1",
          api_key_env: "API_KEY",
        },
      });
      expect(await listDiscoveryIds(app)).toContain("ephemeral");

      const res = await app.inject({
        method: "DELETE",
        url: "/admin/models/ephemeral",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
      });
      expect(res.statusCode).toBe(200);
      expect(await listDiscoveryIds(app)).not.toContain("ephemeral");
    } finally {
      await app.close();
    }
  });

  it("deactivating a model flips its status in discovery", async () => {
    const app = await bootApp();
    try {
      await app.inject({
        method: "POST",
        url: "/admin/models",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
        payload: {
          name: "toggle-me",
          upstream_model: "toggle-me",
          base_url: "https://provider.example/v1",
          api_key_env: "API_KEY",
        },
      });

      let res = await app.inject({ method: "GET", url: "/v1/models" });
      let record = res.json().data.find((m: { id: string }) => m.id === "toggle-me");
      expect(record.status).toBe("active");

      await app.inject({
        method: "POST",
        url: "/admin/models/toggle-me/deactivate",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN },
      });

      res = await app.inject({ method: "GET", url: "/v1/models" });
      record = res.json().data.find((m: { id: string }) => m.id === "toggle-me");
      expect(record.status).toBe("inactive");
    } finally {
      await app.close();
    }
  });
});

describe("refreshRuntimeModels unit", () => {
  it("rebuilds config.models/modelChains from current DB state", async () => {
    openDatabase({ GATEWAY_DB_PATH: join(tempDir, "unit.db") });
    await runMigrations(getDatabase(), allMigrations);
    await seedFromConfig({
      ...baseConfig(),
      models: [
        {
          name: "glm-5",
          upstreamModel: "glm-5",
          baseUrl: "https://provider.example/v1",
          apiKey: "secret-key",
          apiKeyEnv: "API_KEY",
          ownedBy: "llm-gateway",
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
        upstreamSurface: "chat-completions",
        },
        {
          name: "gpt-5",
          upstreamModel: "gpt-5",
          baseUrl: "https://provider.example/v1",
          apiKey: "secret-key",
          apiKeyEnv: "API_KEY",
          ownedBy: "openai",
          created: 1_718_000_000,
          supportsTools: true,
          supportsStreaming: true,
          inputModalities: ["text", "image"],
          outputModalities: ["text"],
          unknownFieldMode: "warn",
          unknownFieldWindowRequests: 100,
          status: "active",
          statusReason: "Seeded",
          statusChangedAt: 1_718_000_000,
        upstreamSurface: "chat-completions",
        },
      ],
    });

    const { refreshRuntimeModels } = await import("../src/runtime-config.js");
    const config = baseConfig();
    config.models = [];
    await refreshRuntimeModels(config, BASE_ENV);

    expect(config.models.map((m) => m.name).sort()).toEqual(["glm-5", "gpt-5"]);
    expect(config.models.find((m) => m.name === "gpt-5")!.inputModalities).toEqual(["text", "image"]);
    expect(config.modelChains).toEqual([]);
  });
});

describe("refreshGatewaySettings unit", () => {
  // Noop logger restored in afterEach so the module-level runtimeConfigLogger
  // does not leak a stub into sibling describe blocks.
  const noopRuntimeConfigLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  let infoSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await closeDatabase();
    tempDir = join(tmpdir(), `llm-gateway-refresh-settings-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    resetCircuitBreakers();
    collectMetrics.reset();
    infoSpy = vi.fn();
    initRuntimeConfigLogger({ ...noopRuntimeConfigLogger, info: infoSpy });
  });

  afterEach(() => {
    initRuntimeConfigLogger(noopRuntimeConfigLogger);
  });

  it("re-reads reloadable gateway fields from the DB singleton and mutates config in-place", async () => {
    openDatabase({ GATEWAY_DB_PATH: join(tempDir, "unit.db") });
    await runMigrations(getDatabase(), allMigrations);
    await seedFromConfig({
      ...baseConfig(),
      models: [
        {
          name: "glm-5",
          upstreamModel: "glm-5",
          baseUrl: "https://provider.example/v1",
          apiKey: "secret-key",
          apiKeyEnv: "API_KEY",
          ownedBy: "llm-gateway",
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
          upstreamSurface: "chat-completions",
        },
      ],
    });

    const config = await applyDatabaseFallbackConfig(
      baseConfig(),
      { missingModels: false, missingModelChains: false },
      BASE_ENV,
    );

    // Bootstrap already populated these from the DB singleton.
    expect(config.requestTimeoutMs).toBe(30000);
    expect(config.maxRetries).toBe(0);
    expect(config.circuitBreakerFailureThreshold).toBe(5);
    expect(config.healthProbeEnabled).toBe(false);

    // Mutate the DB singleton and re-read it.
    await updateGatewayConfig({
      request_timeout_ms: 60000,
      max_retries: 4,
      circuit_breaker_failure_threshold: 3,
      circuit_breaker_cooldown_ms: 12000,
      health_probe_enabled: 1,
      health_probe_quorum: "majority",
      default_model: "glm-5",
    });

    await refreshGatewaySettings(config, BASE_ENV);

    expect(config.requestTimeoutMs).toBe(60000);
    expect(config.maxRetries).toBe(4);
    expect(config.circuitBreakerFailureThreshold).toBe(3);
    expect(config.circuitBreakerCooldownMs).toBe(12000);
    expect(config.healthProbeEnabled).toBe(true);
    expect(config.healthProbeQuorum).toBe("majority");
    expect(config.defaultModel).toBe("glm-5");

    // A null default_model column leaves the existing defaultModel unchanged
    // (the "only override if non-null" stance).
    await updateGatewayConfig({ default_model: null });
    await refreshGatewaySettings(config, BASE_ENV);
    expect(config.defaultModel).toBe("glm-5");
  });

  /**
   * Read the `gateway_config_reloads_total` counter sample for a given outcome
   * label from the singleton registry (mirrors `tests/metrics/collector.test.ts`).
   * Returns undefined when no sample has been recorded for that outcome.
   */
  function readReloadCounter(outcome: string): number | undefined {
    const metric = collectMetrics.registry.getMetricsAsArray().find(
      (m) => m.name === "gateway_config_reloads_total",
    ) as
      | { hashMap: Record<string, { value: number; labels: Record<string, string> }> }
      | undefined;
    if (!metric) return undefined;
    const sample = Object.values(metric.hashMap).find((v) => v.labels.outcome === outcome);
    return sample?.value;
  }

  it("a changing reload logs an applied event with transitioned field names and increments the applied counter", async () => {
    openDatabase({ GATEWAY_DB_PATH: join(tempDir, "applied.db") });
    await runMigrations(getDatabase(), allMigrations);
    await seedFromConfig({ ...baseConfig(), models: [] });

    const config = await applyDatabaseFallbackConfig(
      baseConfig(),
      { missingModels: false, missingModelChains: false },
      BASE_ENV,
    );

    // Bootstrap already ran one (noop) reload under the stub logger; reset the
    // spy + counter so only the changing reload below is observed.
    infoSpy.mockClear();
    collectMetrics.reset();

    await updateGatewayConfig({
      request_timeout_ms: 60000,
      max_retries: 4,
      circuit_breaker_failure_threshold: 3,
      health_probe_quorum: "majority",
    });
    await refreshGatewaySettings(config, BASE_ENV);

    // Pino-style call: object (context) first, message second.
    expect(infoSpy).toHaveBeenCalledTimes(1);
    const [context, message] = infoSpy.mock.calls[0];
    expect(message).toBe("gateway config reloaded");
    expect(context).toMatchObject({ changed: expect.arrayContaining([
      "requestTimeoutMs",
      "maxRetries",
      "circuitBreakerFailureThreshold",
      "healthProbeQuorum",
    ]) });
    // Only the four changed fields transitioned — no unchanged field leaks in.
    expect(context.changed).toHaveLength(4);
    expect(context.transitions).toHaveLength(4);
    for (const t of context.transitions) {
      expect(t).toHaveProperty("field");
      expect(t).toHaveProperty("from");
      expect(t).toHaveProperty("to");
      expect(t.from).not.toEqual(t.to);
    }

    // The applied counter incremented; the noop counter did not.
    expect(readReloadCounter("applied")).toBe(1);
    expect(readReloadCounter("noop")).toBeUndefined();
  });

  it("a no-change reload logs a noop event (changed: []) and increments the noop counter with no applied increment", async () => {
    openDatabase({ GATEWAY_DB_PATH: join(tempDir, "noop.db") });
    await runMigrations(getDatabase(), allMigrations);
    await seedFromConfig({ ...baseConfig(), models: [] });

    const config = await applyDatabaseFallbackConfig(
      baseConfig(),
      { missingModels: false, missingModelChains: false },
      BASE_ENV,
    );

    // Reset after bootstrap so only the no-change reload below is observed.
    infoSpy.mockClear();
    collectMetrics.reset();

    // No DB mutation: the re-read matches the in-memory config exactly.
    await refreshGatewaySettings(config, BASE_ENV);

    expect(infoSpy).toHaveBeenCalledTimes(1);
    const [context, message] = infoSpy.mock.calls[0];
    expect(message).toBe("gateway config reloaded");
    expect(context).toMatchObject({ changed: [], transitions: [] });

    expect(readReloadCounter("noop")).toBe(1);
    expect(readReloadCounter("applied")).toBeUndefined();
  });

  it("is a no-op when no gateway_config singleton row exists", async () => {
    openDatabase({ GATEWAY_DB_PATH: join(tempDir, "empty.db") });
    await runMigrations(getDatabase(), allMigrations);
    // Note: no seedFromConfig, so no singleton row is ensured yet.

    const config = baseConfig();
    // Should not throw and should leave the reloadable fields untouched.
    await expect(refreshGatewaySettings(config, BASE_ENV)).resolves.not.toThrow();
    expect(config.requestTimeoutMs).toBe(30000);
    expect(config.maxRetries).toBe(0);
  });
});

describe("circuit-breaker threshold reload: new entries only", () => {
  beforeEach(async () => {
    await closeDatabase();
    tempDir = join(tmpdir(), `llm-gateway-cb-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    resetCircuitBreakers();
  });

  it("a new breaker uses the refreshed threshold; an existing breaker keeps its old settings", async () => {
    openDatabase({ GATEWAY_DB_PATH: join(tempDir, "cb.db") });
    await runMigrations(getDatabase(), allMigrations);
    await seedFromConfig({ ...baseConfig(), models: [] });

    const config = await applyDatabaseFallbackConfig(
      baseConfig(),
      { missingModels: false, missingModelChains: false },
      BASE_ENV,
    );
    expect(config.circuitBreakerFailureThreshold).toBe(5);

    const identityA: ModelIdentity = {
      baseUrl: "https://a.example",
      upstreamSurface: "chat-completions",
      upstreamModel: "model-a",
    };

    // Create a breaker under the old threshold (5).
    const oldBreaker = getCircuitBreaker(identityA, {
      failureThreshold: config.circuitBreakerFailureThreshold,
      cooldownMs: config.circuitBreakerCooldownMs,
    });
    expect(oldBreaker.state).toBe("closed");

    // Lower the threshold via the DB and refresh the live config.
    await updateGatewayConfig({ circuit_breaker_failure_threshold: 3 });
    await refreshGatewaySettings(config, BASE_ENV);
    expect(config.circuitBreakerFailureThreshold).toBe(3);

    // A NEW model identity is seeded with the refreshed (lowered) threshold.
    const identityB: ModelIdentity = {
      baseUrl: "https://b.example",
      upstreamSurface: "chat-completions",
      upstreamModel: "model-b",
    };
    const newBreaker = getCircuitBreaker(identityB, {
      failureThreshold: config.circuitBreakerFailureThreshold,
      cooldownMs: config.circuitBreakerCooldownMs,
    });

    // Drive both breakers to 3 transient failures. The new breaker (threshold
    // 3) opens; the old breaker (threshold 5) stays closed at 3.
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      oldBreaker.recordFailure(503, now);
      newBreaker.recordFailure(503, now);
    }
    expect(newBreaker.state).toBe("open");
    expect(oldBreaker.state).toBe("closed");
  });
});

describe("Admin PATCH /admin/database → runtime config refresh", () => {
  beforeEach(async () => {
    await closeDatabase();
    tempDir = join(tmpdir(), `llm-gateway-patch-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  });

  it("GET /admin/database returns restart_required as an empty array (stable shape)", async () => {
    const app = await bootApp();
    try {
      const res = await app.inject({
        method: "GET",
        url: "/admin/database",
        headers: ADMIN_HEADERS,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ restart_required: [] });
    } finally {
      await app.close();
    }
  });

  it("a reloadable-only write returns restart_required: [] and emits no restart-required log.warn", async () => {
    const app = await bootApp();
    try {
      const warnSpy = vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
      const res = await patchDatabase(app, { request_timeout_ms: 60000, max_retries: 4 });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ restart_required: [] });
      // No restart-required warn was emitted for reloadable fields.
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("changing rate_limit_rpm emits a log.warn and includes it in restart_required", async () => {
    const app = await bootApp();
    try {
      const warnSpy = vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
      // The DB-sourced default rate_limit_rpm is 60; raise it to 120.
      const res = await patchDatabase(app, { rate_limit_rpm: 120 });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.restart_required).toContain("rate_limit_rpm");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("rate_limit_rpm changed but is not hot-reloadable"),
      );
    } finally {
      await app.close();
    }
  });

  it("changing max_body_size_kb and cors_origin each emit a warn and appear in restart_required", async () => {
    const app = await bootApp();
    try {
      const warnSpy = vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
      const res = await patchDatabase(app, {
        max_body_size_kb: 2048,
        cors_origin: "https://example.test",
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.restart_required).toEqual(
        expect.arrayContaining(["max_body_size_kb", "cors_origin"]),
      );
      // One warn per changed restart-required field.
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it("a no-op write to a restart-required field does not appear in restart_required and emits no warn", async () => {
    const app = await bootApp();
    try {
      const warnSpy = vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
      // Read the live value, then write it back unchanged (a no-op): the field
      // must NOT appear in restart_required and must NOT emit a log.warn.
      const before = await app.inject({
        method: "GET",
        url: "/admin/database",
        headers: ADMIN_HEADERS,
      });
      const liveRpm = (before.json() as { gateway_config: { rate_limit_rpm: number } }).gateway_config
        .rate_limit_rpm;
      const res = await patchDatabase(app, { rate_limit_rpm: liveRpm });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ restart_required: [] });
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("changing a circuit-breaker threshold emits a log.info (new-entries-only) and NOT a restart_required entry", async () => {
    const app = await bootApp();
    try {
      const warnSpy = vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
      const infoSpy = vi.spyOn(app.log, "info").mockImplementation(() => undefined);
      const res = await patchDatabase(app, { circuit_breaker_failure_threshold: 3 });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.restart_required).not.toContain("circuit_breaker_failure_threshold");
      expect(body.restart_required).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining("circuit_breaker_failure_threshold"),
      );
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining("new circuit-breaker entries only"));
    } finally {
      await app.close();
    }
  });

  it("a mixed reloadable + restart-required write reports only the restart-required subset", async () => {
    const app = await bootApp();
    try {
      const warnSpy = vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
      const res = await patchDatabase(app, {
        request_timeout_ms: 90000,
        cors_origin: "https://mixed.test",
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.restart_required).toEqual(["cors_origin"]);
      // Exactly one warn — for cors_origin, not request_timeout_ms.
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("cors_origin"));
    } finally {
      await app.close();
    }
  });
});
