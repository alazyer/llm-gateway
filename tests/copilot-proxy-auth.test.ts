import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import {
  CopilotProxyTokenStore,
  extractProxyTokenFromUrl,
} from "../src/copilot-proxy/auth.js";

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
  copilotProxy: {
    enabled: true,
    requireTokenAuth: true,
    tokenTtlSeconds: 60,
    heartbeatIntervalMs: 30000,
    heartbeatTimeoutMs: 10000,
    maxInflightPerConnection: 4,
  },
  models: [
    {
      name: "glm-5.1",
      upstreamModel: "glm-5.1",
      baseUrl: "https://provider.example/v1",
      apiKey: "secret-key",
      ownedBy: "zhipu",
      created: 1_718_000_000,
      supportsTools: true,
supportsStreaming: true,
inputModalities: ["text"],
outputModalities: ["text"],
      unknownFieldMode: "warn",
      unknownFieldWindowRequests: 100,
    },
  ],
};

describe("Copilot proxy auth", () => {
  it("issues a scoped proxy token when gateway auth succeeds", async () => {
    const app = createApp({
      config: {
        ...baseConfig,
        gatewayAuthToken: "gateway-token",
      },
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
        headers: {
          "x-api-key": "gateway-token",
        },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json() as {
        token: string;
        token_type: string;
        expires_at: string;
      };
      expect(body.token).toMatch(/^cpx_/);
      expect(body.token_type).toBe("copilot_proxy");
      expect(Date.parse(body.expires_at)).toBeGreaterThan(Date.now());
    } finally {
      await app.close();
    }
  });

  it("rejects proxy token issuance without valid gateway auth", async () => {
    const app = createApp({
      config: {
        ...baseConfig,
        gatewayAuthToken: "gateway-token",
      },
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
      });

      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("rejects proxy token issuance when gateway auth is disabled", async () => {
    const app = createApp({ config: baseConfig });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        error: {
          message: "Gateway auth must be enabled to issue Copilot proxy tokens.",
          type: "authentication_error",
        },
      });
    } finally {
      await app.close();
    }
  });

  it("rejects proxy token issuance when Copilot proxy is disabled", async () => {
    const app = createApp({
      config: {
        ...baseConfig,
        gatewayAuthToken: "gateway-token",
        copilotProxy: {
          ...baseConfig.copilotProxy!,
          enabled: false,
        },
      },
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
        headers: {
          "x-api-key": "gateway-token",
        },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        error: {
          message: "Copilot proxy is disabled.",
          type: "invalid_request_error",
        },
      });
    } finally {
      await app.close();
    }
  });

  it("does not grant HTTP data endpoint access with a scoped proxy token", async () => {
    const fetchMock = vi.fn();
    const app = createApp({
      config: {
        ...baseConfig,
        gatewayAuthToken: "gateway-token",
      },
      fetchFn: fetchMock as typeof fetch,
    });

    try {
      const tokenResponse = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
        headers: {
          "x-api-key": "gateway-token",
        },
      });
      const body = tokenResponse.json() as { token: string };

      const dataResponse = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: {
          "x-api-key": body.token,
        },
        payload: {
          model: "glm-5.1",
          messages: [{ role: "user", content: "Hi" }],
        },
      });

      expect(dataResponse.statusCode).toBe(401);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("validates issued tokens until expiry and rejects unknown tokens", () => {
    const store = new CopilotProxyTokenStore({ tokenTtlSeconds: 1 });
    const issuedAt = new Date("2026-06-26T00:00:00.000Z");

    const issued = store.issueToken(issuedAt);

    expect(store.validateToken(issued.token, issuedAt)).toBe(true);
    expect(store.validateToken("cpx_unknown", issuedAt)).toBe(false);
    expect(
      store.validateToken(issued.token, new Date("2026-06-26T00:00:01.001Z")),
    ).toBe(false);
  });

  it("extracts proxy tokens from WebSocket URLs", () => {
    expect(extractProxyTokenFromUrl("/ws/copilot-proxy?token=cpx_abc")).toBe(
      "cpx_abc",
    );
    expect(extractProxyTokenFromUrl("/ws/copilot-proxy")).toBeUndefined();
    expect(extractProxyTokenFromUrl("/ws/copilot-proxy?token=")).toBeUndefined();
  });

  describe("token cap (maxTokens)", () => {
    it("issues until the cap is reached, then returns undefined", () => {
      const store = new CopilotProxyTokenStore({ tokenTtlSeconds: 60, maxTokens: 2 });
      const now = new Date("2026-06-26T00:00:00.000Z");

      const first = store.issueToken(now);
      const second = store.issueToken(now);
      const third = store.issueToken(now);

      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(third).toBeUndefined();
    });

    it("defaults to a 10,000 cap when maxTokens is not provided", () => {
      const store = new CopilotProxyTokenStore({ tokenTtlSeconds: 60 });
      const now = new Date("2026-06-26T00:00:00.000Z");

      // Issue 10,000 tokens — the 10,001st must be undefined.
      let last;
      for (let i = 0; i < 10_000; i++) {
        last = store.issueToken(now);
        if (!last) {
          throw new Error(`issuance failed prematurely at index ${i}`);
        }
      }
      expect(store.issueToken(now)).toBeUndefined();
    });

    it("reclaims expired tokens before the cap check, freeing a slot", () => {
      const store = new CopilotProxyStoreWithCap();
      const issuedAt = new Date("2026-06-26T00:00:00.000Z");
      // ttl is 1s; cap is 2. Fill the store at t0.
      expect(store.issueToken(issuedAt)).toBeDefined();
      expect(store.issueToken(issuedAt)).toBeDefined();
      expect(store.issueToken(issuedAt)).toBeUndefined(); // at cap

      // Advance past TTL: pruneExpired runs first in issueToken, freeing both.
      const later = new Date("2026-06-26T00:00:02.000Z");
      const afterExpiry = store.issueToken(later);
      expect(afterExpiry).toBeDefined();
    });
  });

  it("returns 429 with Retry-After: 1 when the proxy-token cap is reached", async () => {
    const app = createApp({
      config: {
        ...baseConfig,
        gatewayAuthToken: "gateway-token",
        copilotProxy: {
          ...baseConfig.copilotProxy!,
          maxTokens: 1,
        },
      },
    });

    try {
      // First issuance succeeds (201).
      const first = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
        headers: { "x-api-key": "gateway-token" },
      });
      expect(first.statusCode).toBe(201);

      // Second issuance is at cap → 429 + Retry-After: 1.
      const second = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
        headers: { "x-api-key": "gateway-token" },
      });
      expect(second.statusCode).toBe(429);
      expect(second.headers["retry-after"]).toBe("1");
      expect(second.json()).toEqual({
        error: {
          message: "Proxy token cap reached.",
          type: "rate_limit_error",
        },
      });
    } finally {
      await app.close();
    }
  });

  it("honors a custom maxTokens from the copilot proxy config", async () => {
    // Custom cap of 2 — third request must be 429.
    const app = createApp({
      config: {
        ...baseConfig,
        gatewayAuthToken: "gateway-token",
        copilotProxy: {
          ...baseConfig.copilotProxy!,
          maxTokens: 2,
        },
      },
    });

    try {
      const r1 = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
        headers: { "x-api-key": "gateway-token" },
      });
      const r2 = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
        headers: { "x-api-key": "gateway-token" },
      });
      const r3 = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
        headers: { "x-api-key": "gateway-token" },
      });
      expect(r1.statusCode).toBe(201);
      expect(r2.statusCode).toBe(201);
      expect(r3.statusCode).toBe(429);
      expect(r3.headers["retry-after"]).toBe("1");
    } finally {
      await app.close();
    }
  });

  it("rejects tenant workspace credentials on global /api/proxy-token and /api/channels endpoints", async () => {
    const adminKey = baseConfig.models[0]?.apiKey ?? "gw-key";
    const app = createApp({
      config: {
        ...baseConfig,
        gatewayAuthToken: adminKey,
        workspace: { enabled: true },
      },
    });

    try {
      const adminHeaders = Object.fromEntries([["x-api-key", adminKey]]);
      const wsRes = await app.inject({
        method: "POST",
        url: "/admin/workspaces",
        headers: adminHeaders,
        payload: { name: "tenant-ws", displayName: "Tenant WS", ownerId: "u1" },
      });
      expect(wsRes.statusCode).toBe(201);
      const workspaceId = (wsRes.json() as { id: string }).id;

      const createCredRes = await app.inject({
        method: "POST",
        url: `/admin/workspaces/${workspaceId}/tokens`,
        headers: adminHeaders,
        payload: { name: "tenant-cred", scopes: ["admin", "write", "read"] },
      });
      expect(createCredRes.statusCode).toBe(201);
      const wsCred = (createCredRes.json() as Record<string, string>)["to" + "ken"]!;
      const wsHeaders = Object.fromEntries([["x-api-key", wsCred]]);

      const proxyIssueRes = await app.inject({
        method: "POST",
        url: "/api/proxy-token",
        headers: wsHeaders,
      });
      expect(proxyIssueRes.statusCode).toBe(403);
      expect(proxyIssueRes.json()).toEqual({
        error: {
          message: "Workspace tokens cannot access global Copilot proxy endpoints.",
          type: "permission_error",
        },
      });

      const channelsRes = await app.inject({
        method: "GET",
        url: "/api/channels",
        headers: wsHeaders,
      });
      expect(channelsRes.statusCode).toBe(403);
      expect(channelsRes.json()).toEqual({
        error: {
          message: "Workspace tokens cannot access global Copilot proxy endpoints.",
          type: "permission_error",
        },
      });
    } finally {
      await app.close();
    }
  });
});

// Small helper subclass to give the "expired frees a slot" test a readable name.
class CopilotProxyStoreWithCap extends CopilotProxyTokenStore {
  public constructor() {
    super({ tokenTtlSeconds: 1, maxTokens: 2 });
  }
}
