import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";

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

describe("Enhanced health check", () => {
  describe("healthy config returns model count", () => {
    it("returns {ok: true, models: count} when models are configured", async () => {
      const app = createApp({ config: baseConfig });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/healthz",
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true, models: 1, configured: true });
      } finally {
        await app.close();
      }
    });

    it("returns model count for multi-model config", async () => {
      const multiConfig: AppConfig = {
        ...baseConfig,
        models: [
          ...baseConfig.models,
          {
            name: "coder-alias",
            upstreamModel: "provider-internal-coder",
            baseUrl: "https://provider-b.example/v1",
            apiKey: "api-key-b",
            apiKeyEnv: "CODER_API_KEY",
            ownedBy: "custom-provider",
            created: 1_718_000_001,
            supportsTools: true,
supportsStreaming: true,
inputModalities: ["text"],
outputModalities: ["text"],
            unknownFieldMode: "warn",
            unknownFieldWindowRequests: 100,
            status: "active",
            statusReason: "Loaded from config",
            statusChangedAt: 1_718_000_001,
          },
        ],
      };

      const app = createApp({ config: multiConfig });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/healthz",
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true, models: 2, configured: true });
      } finally {
        await app.close();
      }
    });
  });

  describe("zero models returns 200", () => {
    it("returns {ok: true, models: 0, configured: false} when no models are configured", async () => {
      const emptyConfig: AppConfig = {
        ...baseConfig,
        models: [],
      };

      const app = createApp({ config: emptyConfig });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/healthz",
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
          ok: true,
          models: 0,
          configured: false,
        });
      } finally {
        await app.close();
      }
    });
  });

  describe("health probe enabled", () => {
    it("returns {ok: true, models, upstream: reachable} when probe succeeds", async () => {
      const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
        const url = input.toString();
        if (url.endsWith("/models")) {
          return new Response(
            JSON.stringify({ object: "list", data: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify({
            id: "chatcmpl_probe_ok",
            object: "chat.completion",
            created: 1_718_000_000,
            model: "glm-5.1",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const probeConfig: AppConfig = {
        ...baseConfig,
        healthProbeEnabled: true,
      };

      const app = createApp({ config: probeConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/healthz",
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          ok: true,
          models: 1,
          configured: true,
          upstream: "reachable",
        });
        // Additive: per-baseUrl upstreams array with status + latencyMs.
        const body = response.json();
        expect(body.upstreams).toHaveLength(1);
        expect(body.upstreams[0]).toMatchObject({
          baseUrl: "https://provider.example/v1",
          status: "reachable",
        });
        expect(body.upstreams[0].latencyMs).toBeGreaterThanOrEqual(0);
      } finally {
        await app.close();
      }
    });

    it("returns {ok: false, error, upstream: unreachable} with 503 when probe fails", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({ error: "unavailable" }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
      );

      const probeConfig: AppConfig = {
        ...baseConfig,
        healthProbeEnabled: true,
      };

      const app = createApp({ config: probeConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/healthz",
        });

        expect(response.statusCode).toBe(503);
        expect(response.json()).toMatchObject({
          ok: false,
          error: "Upstream unreachable.",
          upstream: "unreachable",
        });
        expect(response.json().upstreams[0]).toMatchObject({
          baseUrl: "https://provider.example/v1",
          status: "unreachable",
        });
      } finally {
        await app.close();
      }
    });

    it("returns 503 when probe throws a network error", async () => {
      const fetchMock = vi.fn(async () => {
        throw new Error("Network error");
      });

      const probeConfig: AppConfig = {
        ...baseConfig,
        healthProbeEnabled: true,
      };

      const app = createApp({ config: probeConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/healthz",
        });

        expect(response.statusCode).toBe(503);
        expect(response.json()).toMatchObject({
          ok: false,
          error: "Upstream unreachable.",
          upstream: "unreachable",
        });
        expect(response.json().upstreams[0]).toMatchObject({
          baseUrl: "https://provider.example/v1",
          status: "unreachable",
        });
      } finally {
        await app.close();
      }
    });

    it("does not probe upstream when health_probe_enabled is false (default)", async () => {
      const fetchMock = vi.fn();

      const app = createApp({ config: baseConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/healthz",
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true, models: 1, configured: true });
        // fetch should NOT have been called for probe
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });
  });

  describe("multi-model /healthz aggregation", () => {
    function model(name: string, baseUrl: string) {
      return {
        name,
        upstreamModel: name,
        baseUrl,
        apiKey: "secret-key",
        apiKeyEnv: `${name.toUpperCase()}_API_KEY`,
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
      };
    }

    it("aggregates 'degraded' + ok:false/503 (quorum 'all') when one of three providers is down", async () => {
      const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
        const url = input.toString();
        if (url.startsWith("https://provider-b.example/v1/models")) {
          return new Response(JSON.stringify({ error: "down" }), { status: 503 });
        }
        return new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 });
      });

      const multiConfig: AppConfig = {
        ...baseConfig,
        healthProbeEnabled: true,
        healthProbeQuorum: "all",
        models: [
          model("a", "https://provider-a.example/v1"),
          model("b", "https://provider-b.example/v1"),
          model("c", "https://provider-c.example/v1"),
        ],
      };

      const app = createApp({ config: multiConfig, fetchFn: fetchMock as typeof fetch });
      try {
        const response = await app.inject({ method: "GET", url: "/healthz" });
        const body = response.json();
        expect(response.statusCode).toBe(503);
        expect(body.ok).toBe(false);
        expect(body.upstream).toBe("degraded");
        expect(body.upstreams).toHaveLength(3);
        const byUrl = Object.fromEntries(body.upstreams.map((u: { baseUrl: string; status: string }) => [u.baseUrl, u.status]));
        expect(byUrl["https://provider-a.example/v1"]).toBe("reachable");
        expect(byUrl["https://provider-b.example/v1"]).toBe("unreachable");
        expect(byUrl["https://provider-c.example/v1"]).toBe("reachable");
      } finally {
        await app.close();
      }
    });

    it("aggregates 'reachable' + ok:true when all providers are reachable", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 }),
      );
      const multiConfig: AppConfig = {
        ...baseConfig,
        healthProbeEnabled: true,
        healthProbeQuorum: "all",
        models: [
          model("a", "https://provider-a.example/v1"),
          model("b", "https://provider-b.example/v1"),
        ],
      };

      const app = createApp({ config: multiConfig, fetchFn: fetchMock as typeof fetch });
      try {
        const response = await app.inject({ method: "GET", url: "/healthz" });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.ok).toBe(true);
        expect(body.upstream).toBe("reachable");
        expect(body.upstreams).toHaveLength(2);
        expect(body.upstreams.every((u: { status: string }) => u.status === "reachable")).toBe(true);
      } finally {
        await app.close();
      }
    });

    it("quorum 'majority' returns ok:true when a majority is reachable (one of three down)", async () => {
      const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
        const url = input.toString();
        if (url.startsWith("https://provider-c.example/v1/models")) {
          return new Response(JSON.stringify({ error: "down" }), { status: 503 });
        }
        return new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 });
      });
      const multiConfig: AppConfig = {
        ...baseConfig,
        healthProbeEnabled: true,
        healthProbeQuorum: "majority",
        models: [
          model("a", "https://provider-a.example/v1"),
          model("b", "https://provider-b.example/v1"),
          model("c", "https://provider-c.example/v1"),
        ],
      };

      const app = createApp({ config: multiConfig, fetchFn: fetchMock as typeof fetch });
      try {
        const response = await app.inject({ method: "GET", url: "/healthz" });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        // 2 of 3 reachable → majority quorum met → ok:true, aggregate "degraded".
        expect(body.ok).toBe(true);
        expect(body.upstream).toBe("degraded");
      } finally {
        await app.close();
      }
    });

    it("deduplicates by baseUrl — two models on the same provider probe once", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 }),
      );
      const multiConfig: AppConfig = {
        ...baseConfig,
        healthProbeEnabled: true,
        healthProbeQuorum: "all",
        models: [
          model("a1", "https://provider-a.example/v1"),
          model("a2", "https://provider-a.example/v1"),
        ],
      };

      const app = createApp({ config: multiConfig, fetchFn: fetchMock as typeof fetch });
      try {
        const response = await app.inject({ method: "GET", url: "/healthz" });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        // Two models, one distinct baseUrl → one probe, one upstream entry.
        expect(body.models).toBe(2);
        expect(body.upstreams).toHaveLength(1);
        // The fetch was called exactly once (deduplicated).
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    });
  });
});
