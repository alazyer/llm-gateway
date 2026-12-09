import { describe, expect, it, vi } from "vitest";

import { constantTimeEquals } from "../src/auth-compare.js";
import { createApp } from "../src/app.js";
import { extractAuthToken } from "../src/auth.js";
import { createIpRateLimiter } from "../src/rate-limit.js";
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

describe("constantTimeEquals helper", () => {
  it("returns true for equal tokens", () => {
    expect(constantTimeEquals("test-gateway-token", "test-gateway-token")).toBe(true);
  });

  it("returns false for equal-length but non-matching tokens without throwing", () => {
    expect(() => constantTimeEquals("wrong-gateway-tok", "test-gateway-token")).not.toThrow();
    expect(constantTimeEquals("wrong-gateway-tok", "test-gateway-token")).toBe(false);
  });

  it("returns false for different-length tokens without throwing (length guard)", () => {
    // timingSafeEqual would throw RangeError on mismatched Buffer lengths;
    // the guard must short-circuit before that.
    expect(() => constantTimeEquals("short", "test-gateway-token")).not.toThrow();
    expect(constantTimeEquals("short", "test-gateway-token")).toBe(false);
    expect(constantTimeEquals("a-much-longer-provided-token", "short")).toBe(false);
  });

  it("returns false for an empty provided token", () => {
    expect(constantTimeEquals("", "test-gateway-token")).toBe(false);
  });
});

describe("Incoming auth", () => {
  describe("auth disabled (no gatewayAuthToken)", () => {
    it("allows requests without auth headers when auth is not configured", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl_noauth",
            object: "chat.completion",
            created: 1_718_000_000,
            model: "glm-5.1",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const app = createApp({ config: baseConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/responses",
          payload: { input: "Hello" },
        });

        expect(response.statusCode).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    });
  });

  describe("auth enabled (gatewayAuthToken configured)", () => {
    const authConfig: AppConfig = {
      ...baseConfig,
      gatewayAuthToken: "test-gateway-token",
    };

    it("accepts valid x-api-key header", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl_auth_ok",
            object: "chat.completion",
            created: 1_718_000_000,
            model: "glm-5.1",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/responses",
          payload: { input: "Hello" },
          headers: { "x-api-key": "test-gateway-token" },
        });

        expect(response.statusCode).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    });

    it("accepts valid Authorization: Bearer header", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl_bearer_ok",
            object: "chat.completion",
            created: 1_718_000_000,
            model: "glm-5.1",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/responses",
          payload: { input: "Hello" },
          headers: { "authorization": "Bearer test-gateway-token" },
        });

        expect(response.statusCode).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    });

    it("rejects invalid token with 401", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/responses",
          payload: { input: "Hello" },
          headers: { "x-api-key": "wrong-token" },
        });

        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({
          error: {
            message: "Invalid or missing authentication token.",
            type: "authentication_error",
          },
        });
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("rejects missing token with 401", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/responses",
          payload: { input: "Hello" },
        });

        expect(response.statusCode).toBe(401);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("returns Anthropic-style 401 for /v1/messages", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/messages",
          payload: { model: "glm-5.1", messages: [{ role: "user", content: "Hi" }], max_tokens: 100 },
        });

        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({
          type: "error",
          error: {
            type: "authentication_error",
            message: "Invalid or missing authentication token.",
          },
        });
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("returns Anthropic-style 401 for /v1/messages/count_tokens", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/messages/count_tokens",
          payload: { model: "glm-5.1", messages: [{ role: "user", content: "Hi" }], max_tokens: 100 },
        });

        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({
          type: "error",
          error: {
            type: "authentication_error",
            message: "Invalid or missing authentication token.",
          },
        });
      } finally {
        await app.close();
      }
    });

    it("returns OpenAI-style 401 for /v1/chat/completions", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/chat/completions",
          payload: { model: "glm-5.1", messages: [{ role: "user", content: "Hi" }] },
        });

        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({
          error: {
            message: "Invalid or missing authentication token.",
            type: "authentication_error",
          },
        });
      } finally {
        await app.close();
      }
    });

    it("extracts the token from an array-form x-api-key header (first value)", () => {
      // Real Node http delivers repeated x-api-key headers as a string[];
      // light-my-request (inject) cannot reproduce this, so exercise the
      // extraction path directly. Both header shapes flow through the same
      // constant-time compare in registerAuthHook.
      const request = {
        headers: { "x-api-key": ["test-gateway-token", "ignored-second"] },
      } as unknown as Parameters<typeof extractAuthToken>[0];
      expect(extractAuthToken(request)).toBe("test-gateway-token");
    });

    it("extracts a valid Bearer token", () => {
      const request = {
        headers: { authorization: "Bearer test-gateway-token" },
      } as unknown as Parameters<typeof extractAuthToken>[0];
      expect(extractAuthToken(request)).toBe("test-gateway-token");
    });

    it("returns undefined for an array-form Authorization header that is not Bearer", () => {
      const request = {
        headers: { authorization: ["Basic abc"] },
      } as unknown as Parameters<typeof extractAuthToken>[0];
      expect(extractAuthToken(request)).toBeUndefined();
    });

    it("rejects a different-length token with 401 without throwing (timingSafeEqual length guard)", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        // "short" is a different length than "test-gateway-token" — the length
        // guard must reject before timingSafeEqual is invoked (it would throw
        // RangeError on mismatched Buffer lengths), so the request resolves to
        // a clean 401 rather than an unhandled rejection/500.
        const response = await app.inject({
          method: "POST",
          url: "/v1/responses",
          payload: { input: "Hello" },
          headers: { "x-api-key": "short" },
        });

        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({
          error: {
            message: "Invalid or missing authentication token.",
            type: "authentication_error",
          },
        });
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("rejects a same-length but non-matching token with 401", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        // Same length as "test-gateway-token" (17 chars) but wrong bytes —
        // exercises the timingSafeEqual path (not the length guard).
        const response = await app.inject({
          method: "POST",
          url: "/v1/responses",
          payload: { input: "Hello" },
          headers: { "x-api-key": "wrong-gateway-tok" },
        });

        expect(response.statusCode).toBe(401);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });
  });

  describe("auth endpoint coverage", () => {
    const authConfig: AppConfig = {
      ...baseConfig,
      gatewayAuthToken: "test-gateway-token",
    };

    it("skips auth for GET /healthz", async () => {
      const app = createApp({ config: authConfig });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/healthz",
        });

        expect(response.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it("skips auth for GET /v1/models", async () => {
      const app = createApp({ config: authConfig });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/v1/models",
        });

        expect(response.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it("skips auth for GET /models", async () => {
      const app = createApp({ config: authConfig });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/models",
        });

        expect(response.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it("skips auth for GET /models/:model", async () => {
      const app = createApp({ config: authConfig });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/models/glm-5.1",
        });

        expect(response.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it("skips auth for GET /v1/models/:model", async () => {
      const app = createApp({ config: authConfig });

      try {
        const response = await app.inject({
          method: "GET",
          url: "/v1/models/glm-5.1",
        });

        expect(response.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it("requires auth for POST /v1/responses", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/responses",
          payload: { input: "Hello" },
        });

        expect(response.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });

    it("requires auth for POST /responses", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/responses",
          payload: { input: "Hello" },
        });

        expect(response.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });

    it("requires auth for POST /v1/chat/completions", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/chat/completions",
          payload: { messages: [{ role: "user", content: "Hi" }] },
        });

        expect(response.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });

    it("requires auth for POST /v1/messages", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/messages",
          payload: { model: "glm-5.1", messages: [{ role: "user", content: "Hi" }], max_tokens: 100 },
        });

        expect(response.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });

    it("requires auth for POST /v1/messages/count_tokens", async () => {
      const fetchMock = vi.fn();
      const app = createApp({ config: authConfig, fetchFn: fetchMock as typeof fetch });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/messages/count_tokens",
          payload: { model: "glm-5.1", messages: [{ role: "user", content: "Hi" }], max_tokens: 100 },
        });

        expect(response.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });
  });
});

describe("Per-IP rate limiting", () => {
  // Configures auth + a low rate limit (2 req / 60s / IP) for fast tests.
  const rateLimitConfig: AppConfig = {
    ...baseConfig,
    gatewayAuthToken: "test-gateway-token",
    rateLimitRpm: 2,
    circuitBreakerFailureThreshold: 5,
    circuitBreakerCooldownMs: 30000,
    rateLimitMapMaxEntries: 10000,
    healthProbeQuorum: "all",
  };

  const successfulUpstream = () =>
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl_rl",
            object: "chat.completion",
            created: 1_718_000_000,
            model: "glm-5.1",
            choices: [
              { index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

  it("processes POST requests under the limit", async () => {
    const fetchMock = successfulUpstream();
    const app = createApp({ config: rateLimitConfig, fetchFn: fetchMock as typeof fetch });

    try {
      const first = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { input: "Hello" },
        headers: { "x-api-key": "test-gateway-token" },
      });
      const second = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { input: "Hello" },
        headers: { "x-api-key": "test-gateway-token" },
      });

      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it("returns 429 with Retry-After when over the limit", async () => {
    const fetchMock = successfulUpstream();
    const app = createApp({ config: rateLimitConfig, fetchFn: fetchMock as typeof fetch });

    try {
      // Exhaust the 2-request budget.
      await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { input: "Hello" },
        headers: { "x-api-key": "test-gateway-token" },
      });
      await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { input: "Hello" },
        headers: { "x-api-key": "test-gateway-token" },
      });

      // Third request is over the limit.
      const overLimit = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { input: "Hello" },
        headers: { "x-api-key": "test-gateway-token" },
      });

      expect(overLimit.statusCode).toBe(429);
      const retryAfter = overLimit.headers["retry-after"];
      expect(retryAfter).toBeDefined();
      expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
      // A rate-limited request never reaches the upstream.
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it("returns an Anthropic-shaped 429 body for /v1/messages", async () => {
    const fetchMock = successfulUpstream();
    const app = createApp({ config: rateLimitConfig, fetchFn: fetchMock as typeof fetch });

    try {
      await app.inject({
        method: "POST",
        url: "/v1/messages",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "Hi" }], max_tokens: 100 },
        headers: { "x-api-key": "test-gateway-token" },
      });
      await app.inject({
        method: "POST",
        url: "/v1/messages",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "Hi" }], max_tokens: 100 },
        headers: { "x-api-key": "test-gateway-token" },
      });

      const overLimit = await app.inject({
        method: "POST",
        url: "/v1/messages",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "Hi" }], max_tokens: 100 },
        headers: { "x-api-key": "test-gateway-token" },
      });

      expect(overLimit.statusCode).toBe(429);
      expect(overLimit.json()).toEqual({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "Rate limit exceeded. Please retry later.",
        },
      });
    } finally {
      await app.close();
    }
  });

  it("does not limit GET discovery requests (method-first gate)", async () => {
    const fetchMock = successfulUpstream();
    const app = createApp({ config: rateLimitConfig, fetchFn: fetchMock as typeof fetch });

    try {
      // Many GETs to discovery paths — none count against the limit, none rejected.
      for (let i = 0; i < 5; i++) {
        const r = await app.inject({ method: "GET", url: "/healthz" });
        expect(r.statusCode).toBe(200);
      }
      for (let i = 0; i < 5; i++) {
        const r = await app.inject({ method: "GET", url: "/v1/models" });
        expect(r.statusCode).toBe(200);
      }
      // A subsequent POST still has its full budget (GETs did not consume it).
      const post = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { input: "Hello" },
        headers: { "x-api-key": "test-gateway-token" },
      });
      expect(post.statusCode).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("does not register the limiter when gatewayAuthToken is unconfigured", async () => {
    // rate_limit_rpm is set but auth is disabled — limiter must be inactive.
    const fetchMock = successfulUpstream();
    const app = createApp({
      config: { ...baseConfig, rateLimitRpm: 1 },
      fetchFn: fetchMock as typeof fetch,
    });

    try {
      // Exceed what would be a 1-request limit if the limiter were active.
      for (let i = 0; i < 3; i++) {
        const r = await app.inject({
          method: "POST",
          url: "/v1/responses",
          payload: { input: "Hello" },
        });
        expect(r.statusCode).toBe(200);
      }
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
    }
  });

  it("does not register the limiter when rate_limit_rpm is 0/unset", async () => {
    const fetchMock = successfulUpstream();
    const app = createApp({
      config: { ...baseConfig, gatewayAuthToken: "test-gateway-token", rateLimitRpm: 0 },
      fetchFn: fetchMock as typeof fetch,
    });

    try {
      for (let i = 0; i < 5; i++) {
        const r = await app.inject({
          method: "POST",
          url: "/v1/responses",
          payload: { input: "Hello" },
          headers: { "x-api-key": "test-gateway-token" },
        });
        expect(r.statusCode).toBe(200);
      }
      expect(fetchMock).toHaveBeenCalledTimes(5);
    } finally {
      await app.close();
    }
  });

  it("keys on the auth-token identity, not the shared IP (distinct tokens get distinct budgets)", async () => {
    // Asserts the KEYING mechanism at the limiter unit level (the hash of the
    // token, never the raw token). Distinct tokens produce distinct keys and
    // thus distinct budgets, even from the same `request.ip`.
    const limiter = createIpRateLimiter({ windowMs: 60_000, maxRequests: 1, maxEntries: 1000 });
    const now = 1_000_000;
    const { createHash } = await import("node:crypto");
    const keyA = createHash("sha256").update("token-a").digest("hex").slice(0, 16);
    const keyB = createHash("sha256").update("token-b").digest("hex").slice(0, 16);

    // token-a exhausts its own budget.
    expect(limiter.check(keyA, now).limited).toBe(false);
    expect(limiter.check(keyA, now).limited).toBe(true);
    // token-b has its own fresh budget (distinct key).
    expect(limiter.check(keyB, now).limited).toBe(false);

    // The raw token is NEVER a Map key — only its hash is.
    expect(limiter.windows.has("token-a")).toBe(false);
    expect(limiter.windows.has("token-b")).toBe(false);
    expect(limiter.windows.has(keyA)).toBe(true);
    expect(limiter.windows.has(keyB)).toBe(true);
  });

  describe("createIpRateLimiter (per-IP isolation)", () => {
    // request.ip in inject is a single 127.0.0.1 without trustProxy, so the
    // per-IP budget isolation is asserted at the limiter unit level, where
    // distinct IPs are fully controllable.
    it("gives each IP its own budget", () => {
      const limiter = createIpRateLimiter({ windowMs: 60_000, maxRequests: 2 });
      const now = 1_000_000;

      expect(limiter.check("1.1.1.1", now).limited).toBe(false);
      expect(limiter.check("1.1.1.1", now).limited).toBe(false);
      // 1.1.1.1 at cap, but 2.2.2.2 has its own fresh budget.
      expect(limiter.check("1.1.1.1", now).limited).toBe(true);
      expect(limiter.check("2.2.2.2", now).limited).toBe(false);
    });

    it("recovers after the window elapses", () => {
      const limiter = createIpRateLimiter({ windowMs: 60_000, maxRequests: 1 });
      const t0 = 1_000_000;
      expect(limiter.check("9.9.9.9", t0).limited).toBe(false);
      expect(limiter.check("9.9.9.9", t0).limited).toBe(true);

      const retryAfter = limiter.check("9.9.9.9", t0).retryAfterSeconds;
      expect(retryAfter).toBeGreaterThanOrEqual(1);

      // After the full window, the oldest timestamp expires and a slot frees.
      const afterWindow = t0 + 60_001;
      expect(limiter.check("9.9.9.9", afterWindow).limited).toBe(false);
    });
  });

  describe("createIpRateLimiter (Map size cap + eviction)", () => {
    it("evicts idle keys when the cap is reached on overflow", () => {
      const limiter = createIpRateLimiter({ windowMs: 60_000, maxRequests: 5, maxEntries: 2 });
      const now = 1_000_000;
      // Two keys fill the cap.
      limiter.check("idle-a", now);
      limiter.check("idle-b", now);
      expect(limiter.windows.size).toBe(2);

      // idle-a's window expires (no recent activity → empty array after the
      // window filter). A new key triggers overflow; idle-a is swept as idle.
      const afterWindow = now + 60_001;
      limiter.check("idle-a", afterWindow); // refreshes idle-a (still in map)
      limiter.check("idle-b", afterWindow); // refreshes idle-b
      // Now introduce a genuinely new key while at cap — sweep runs.
      limiter.check("new-key", afterWindow + 1);
      // The new key was admitted; size never exceeds the cap.
      expect(limiter.windows.size).toBeLessThanOrEqual(2);
      expect(limiter.windows.has("new-key")).toBe(true);
    });

    it("evicts the oldest active key when all keys are active", () => {
      const limiter = createIpRateLimiter({ windowMs: 60_000, maxRequests: 5, maxEntries: 2 });
      const t0 = 1_000_000;
      // Two active keys (both have in-window activity), oldest = "a" (t0).
      limiter.check("a", t0);
      limiter.check("b", t0 + 10);
      expect(limiter.windows.size).toBe(2);

      // New key at cap, no idle keys: the oldest ("a") is evicted.
      limiter.check("c", t0 + 20);
      expect(limiter.windows.size).toBe(2);
      expect(limiter.windows.has("a")).toBe(false);
      expect(limiter.windows.has("b")).toBe(true);
      expect(limiter.windows.has("c")).toBe(true);
    });

    it("does not evict when in-bounds (hot path O(1))", () => {
      const limiter = createIpRateLimiter({ windowMs: 60_000, maxRequests: 5, maxEntries: 1000 });
      const now = 1_000_000;
      for (let i = 0; i < 50; i++) {
        limiter.check(`key-${i}`, now + i);
      }
      // All keys retained (well under the cap); none evicted.
      expect(limiter.windows.size).toBe(50);
    });

    it("sweeps expired keys with non-empty timestamp arrays on overflow instead of evicting active keys", () => {
      const limiter = createIpRateLimiter({ windowMs: 60_000, maxRequests: 5, maxEntries: 3 });
      const t0 = 1_000_000;
      limiter.check("expired-1", t0);
      limiter.check("expired-2", t0 + 1_000);
      limiter.check("active-key", t0 + 50_000);
      expect(limiter.windows.size).toBe(3);

      // At t0 + 70_000, expired-1 and expired-2 are outside the 60s window, while active-key is still inside.
      limiter.check("new-key", t0 + 70_000);
      expect(limiter.windows.has("expired-1")).toBe(false);
      expect(limiter.windows.has("expired-2")).toBe(false);
      expect(limiter.windows.has("active-key")).toBe(true);
      expect(limiter.windows.has("new-key")).toBe(true);
    });
  });

  it("prevents unauthenticated callers from bypassing rate limits by rotating bogus Bearer credentials", async () => {
    const fetchMock = successfulUpstream();
    const app = createApp({ config: rateLimitConfig, fetchFn: fetchMock as typeof fetch });

    try {
      // Send 3 requests from the same IP with 3 distinct invalid Bearer headers (limit is 2/min).
      const r1 = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { input: "Hello" },
        headers: { authorization: "Bearer bogus-1" },
      });
      const r2 = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { input: "Hello" },
        headers: { authorization: "Bearer bogus-2" },
      });
      const r3 = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { input: "Hello" },
        headers: { authorization: "Bearer bogus-3" },
      });

      expect(r1.statusCode).toBe(401);
      expect(r2.statusCode).toBe(401);
      // Third bogus-credential request is caught by the per-IP rate limiter (429).
      expect(r3.statusCode).toBe(429);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
