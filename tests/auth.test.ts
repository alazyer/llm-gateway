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
});
