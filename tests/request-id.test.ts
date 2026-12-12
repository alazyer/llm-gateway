import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";

/**
 * B1/B2: the gateway generates a UUID v4 request id (honoring an inbound
 * `X-Request-ID` when valid) and echoes it back on every response — 2xx, 4xx,
 * 5xx, and 429 — idempotently (a route-set header is not overwritten).
 */

const baseConfig: AppConfig = {
  host: "127.0.0.1",
  port: 3001,
  logLevel: "silent",
  upstreamBaseUrl: "https://provider.example/v1",
  defaultModel: "glm-5.1",
  requestTimeoutMs: 30000,
  maxRetries: 0,
  maxBodySizeKb: 1024,
  healthProbeEnabled: false,
  rateLimitRpm: 1,
  circuitBreakerFailureThreshold: 5,
  circuitBreakerCooldownMs: 30000,
  rateLimitMapMaxEntries: 10000,
  healthProbeQuorum: "all",
  gatewayAuthToken: "gateway-secret",
  workspace: { enabled: false },
  models: [
    {
      name: "glm-5.1",
      upstreamModel: "glm-5.1",
      baseUrl: "https://provider.example/v1",
      apiKey: "secret-key",
      apiKeyEnv: "GLM_API_KEY",
      ownedBy: "zhipu",
      created: 1_718_000_000,
      supportsTools: true,
      supportsStreaming: true,
      inputModalities: ["text"],
      outputModalities: ["text"],
      unknownFieldMode: "warn",
      unknownFieldWindowRequests: 100,
      status: "active",
      statusReason: "Loaded from config",
      statusChangedAt: 1_718_000_000,
    },
  ],
};

describe("X-Request-ID echo (B1/B2)", () => {
  it("echoes a generated X-Request-ID on a 2xx /healthz response", async () => {
    const app = createApp({ config: baseConfig });
    try {
      const response = await app.inject({ method: "GET", url: "/healthz" });
      expect(response.statusCode).toBe(200);
      const id = response.headers["x-request-id"];
      expect(typeof id).toBe("string");
      expect((id as string).length).toBeGreaterThan(0);
      // Generated UUID v4 shape (36 chars, hyphen-separated).
      expect(id as string).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    } finally {
      await app.close();
    }
  });

  it("honors a valid inbound X-Request-ID instead of generating one", async () => {
    const app = createApp({ config: baseConfig });
    try {
      const inbound = "caller-trace-1234567890";
      const response = await app.inject({
        method: "GET",
        url: "/healthz",
        headers: { "x-request-id": inbound },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["x-request-id"]).toBe(inbound);
    } finally {
      await app.close();
    }
  });

  it("falls back to a generated id when the inbound X-Request-ID carries a newline (log-injection guard)", async () => {
    const app = createApp({ config: baseConfig });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/healthz",
        headers: { "x-request-id": "evil\nset-header: x" },
      });
      expect(response.statusCode).toBe(200);
      const id = response.headers["x-request-id"] as string;
      expect(id).not.toContain("\n");
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    } finally {
      await app.close();
    }
  });

  it("echoes X-Request-ID on a 401 auth-error response", async () => {
    const app = createApp({ config: baseConfig });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "glm-5.1", messages: [] },
      });
      expect(response.statusCode).toBe(401);
      const id = response.headers["x-request-id"];
      expect(typeof id).toBe("string");
      expect((id as string).length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it("echoes X-Request-ID on a 429 rate-limit response", async () => {
    const app = createApp({ config: baseConfig });
    try {
      // rate_limit_rpm = 1: the first POST is allowed (and 401s on auth), but
      // we fire several concurrent unauthenticated POSTs to force a 429 from the
      // rate limiter (it runs before auth). At least one response must be 429
      // and carry an echoed X-Request-ID.
      const responses = await Promise.all(
        Array.from({ length: 6 }, () =>
          app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            payload: { model: "glm-5.1", messages: [] },
          }),
        ),
      );
      const limited = responses.filter((r) => r.statusCode === 429);
      expect(limited.length).toBeGreaterThan(0);
      for (const r of limited) {
        const id = r.headers["x-request-id"];
        expect(typeof id).toBe("string");
        expect((id as string).length).toBeGreaterThan(0);
      }
    } finally {
      await app.close();
    }
  });
});
