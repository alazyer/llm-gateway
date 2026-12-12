import { describe, expect, it, vi } from "vitest";

import type { FastifyReply } from "fastify";
import type { AppConfig, GatewayModelConfig } from "../src/config.js";
import {
  ChainBudgetExceededError,
  ChainExhaustedError,
  ChainInactiveError,
  type ChainAttempt,
} from "../src/chain-executor.js";
import { GatewayError, RouteError } from "../src/errors.js";
import {
  findChain,
  findConfiguredModel,
  filterActiveModels,
  ensureModelRuntimeReady,
} from "../src/routes/model-resolution.js";
import { sendRouteError } from "../src/routes/error-senders.js";
import { requestUsesTools, setSseHeaders } from "../src/shared.js";
import { UpstreamHttpError } from "../src/upstream/chat-completions-client.js";

// ---------------------------------------------------------------------------
// Minimal FastifyReply mock: records the code set, the content-type, and the
// body sent, so the unified-error-handling spec scenarios can assert exact
// status / content-type / JSON body without spinning up a real server.
// ---------------------------------------------------------------------------

interface CapturedReply {
  code: number;
  contentType: string | undefined;
  body: unknown;
}

function createReplyMock(): { reply: FastifyReply; captured: CapturedReply } {
  const captured: CapturedReply = { code: 0, contentType: undefined, body: undefined };
  const reply = {
    type(contentType: string) {
      captured.contentType = contentType;
      return reply;
    },
    code(status: number) {
      captured.code = status;
      return reply;
    },
    send(body: unknown) {
      captured.body = body;
      return reply;
    },
    header() {
      return reply;
    },
    // The error sender only reads `reply.log`; a no-op logger satisfies the type.
    log: {
      warn: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      fatal: vi.fn(),
      silent: vi.fn(),
      child: vi.fn(() => reply.log),
    },
  } as unknown as FastifyReply;
  return { reply, captured };
}

// ---------------------------------------------------------------------------
// Error-category fixtures
// ---------------------------------------------------------------------------

function makeUpstreamError(statusCode = 503): UpstreamHttpError {
  return new UpstreamHttpError(statusCode, "Service Unavailable", "upstream body");
}

function makeChainInactiveError(): ChainInactiveError {
  return new ChainInactiveError("my-chain", 1, 3);
}

function makeChainExhaustedError(): ChainExhaustedError {
  const attempts: ChainAttempt[] = [
    { model: "a", attemptIndex: 0, outcome: "retryable-error", statusCode: 503 },
  ];
  return new ChainExhaustedError("my-chain", 1, attempts);
}

function makeChainBudgetExceededError(): ChainBudgetExceededError {
  return new ChainBudgetExceededError("my-chain");
}

// ---------------------------------------------------------------------------
// GatewayError / RouteError instanceof recognition
// ---------------------------------------------------------------------------

describe("GatewayError / RouteError instanceof recognition", () => {
  it("RouteError extends GatewayError", () => {
    const error = new RouteError(400, "bad");
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toBeInstanceOf(RouteError);
    expect(error).toBeInstanceOf(Error);
  });

  it("preserves the (statusCode, message, details?) constructor signature", () => {
    const error = new RouteError(404, "not found", { chain: "x" });
    expect(error.statusCode).toBe(404);
    expect(error.message).toBe("not found");
    expect(error.details).toEqual({ chain: "x" });
    expect(error.name).toBe("RouteError");
  });

  it("omits details when not provided", () => {
    const error = new RouteError(500, "boom");
    expect(error.details).toBeUndefined();
  });

  it("distinguishes RouteError from the chain / upstream classes", () => {
    // UpstreamHttpError / chain errors are NOT GatewayError subclasses —
    // instanceof GatewayError matches RouteError only.
    expect(makeUpstreamError()).not.toBeInstanceOf(GatewayError);
    expect(makeChainInactiveError()).not.toBeInstanceOf(GatewayError);
    expect(makeChainExhaustedError()).not.toBeInstanceOf(GatewayError);
    expect(makeChainBudgetExceededError()).not.toBeInstanceOf(GatewayError);
  });
});

// ---------------------------------------------------------------------------
// sendRouteError: every format × category × status-band scenario
// (acceptance criteria are the unified-error-handling spec scenarios)
// ---------------------------------------------------------------------------

describe("sendRouteError", () => {
  it("sets content-type to application/json; charset=utf-8 for every format", () => {
    for (const format of ["gateway", "anthropic", "openai"] as const) {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, new RouteError(400, "x"), reply.log, format, "req-1");
      expect(captured.contentType).toBe("application/json; charset=utf-8");
    }
  });

  describe("gateway format", () => {
    it("UpstreamHttpError -> upstream statusCode + upstream envelope", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, makeUpstreamError(503), reply.log, "gateway", "req");
      expect(captured.code).toBe(503);
      expect(captured.body).toEqual({
        error: "Upstream request failed.",
        upstream: { statusCode: 503, statusText: "Service Unavailable" },
      });
    });

    it("ChainInactiveError -> 503 + chain metadata", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, makeChainInactiveError(), reply.log, "gateway", "req");
      expect(captured.code).toBe(503);
      expect(captured.body).toEqual({
        error: expect.any(String),
        chain: "my-chain",
        activeModels: 1,
        totalModels: 3,
      });
    });

    it("ChainExhaustedError -> 502 + chain metadata", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, makeChainExhaustedError(), reply.log, "gateway", "req");
      expect(captured.code).toBe(502);
      expect(captured.body).toMatchObject({
        error: expect.any(String),
        chain: "my-chain",
        modelsTried: 1,
        attempts: expect.any(Array),
      });
    });

    it("ChainBudgetExceededError -> 504 + chain name only", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, makeChainBudgetExceededError(), reply.log, "gateway", "req");
      expect(captured.code).toBe(504);
      expect(captured.body).toEqual({ error: expect.any(String), chain: "my-chain" });
    });

    it("RouteError<500 -> statusCode + details spread at top level", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(
        reply,
        new RouteError(400, "bad request", { foo: "bar" }),
        reply.log,
        "gateway",
        "req",
      );
      expect(captured.code).toBe(400);
      expect(captured.body).toEqual({ error: "bad request", foo: "bar" });
    });

    it("RouteError without details -> only the error message", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, new RouteError(404, "not found"), reply.log, "gateway", "req");
      expect(captured.body).toEqual({ error: "not found" });
    });

    it("unknown Error -> 500 + { error: message }", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, new Error("kaboom"), reply.log, "gateway", "req");
      expect(captured.code).toBe(500);
      expect(captured.body).toEqual({ error: "kaboom" });
    });

    it("non-Error value -> 500 + { error: String(value) }", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, "string failure", reply.log, "gateway", "req");
      expect(captured.code).toBe(500);
      expect(captured.body).toEqual({ error: "string failure" });
    });
  });

  describe("anthropic format", () => {
    it("UpstreamHttpError -> upstream statusCode + api_error envelope", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, makeUpstreamError(502), reply.log, "anthropic", "req");
      expect(captured.code).toBe(502);
      expect(captured.body).toEqual({
        type: "error",
        error: { type: "api_error", message: "Upstream request failed." },
      });
    });

    it("RouteError<500 -> invalid_request_error", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, new RouteError(400, "bad"), reply.log, "anthropic", "req");
      expect(captured.code).toBe(400);
      expect(captured.body).toEqual({
        type: "error",
        error: { type: "invalid_request_error", message: "bad" },
      });
    });

    it("RouteError>=500 -> api_error", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, new RouteError(500, "boom"), reply.log, "anthropic", "req");
      expect(captured.code).toBe(500);
      expect(captured.body).toEqual({
        type: "error",
        error: { type: "api_error", message: "boom" },
      });
    });

    it.each([
      ["ChainInactiveError", makeChainInactiveError(), 503],
      ["ChainExhaustedError", makeChainExhaustedError(), 502],
      ["ChainBudgetExceededError", makeChainBudgetExceededError(), 504],
    ] as const)("collapses %s to api_error envelope with no chain metadata", (_label, error, status) => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, error, reply.log, "anthropic", "req");
      expect(captured.code).toBe(status);
      expect(captured.body).toEqual({
        type: "error",
        error: { type: "api_error", message: (error as Error).message },
      });
      // No chain metadata fields leak into the Anthropic envelope (only the
      // message, which legitimately mentions the chain name, is present).
      const body = captured.body as Record<string, unknown>;
      expect(body).not.toHaveProperty("chain");
      expect(body).not.toHaveProperty("activeModels");
      expect(body).not.toHaveProperty("totalModels");
      expect(body).not.toHaveProperty("modelsTried");
      expect(body).not.toHaveProperty("attempts");
    });

    it("unknown Error -> 500 + api_error envelope", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, new Error("kaboom"), reply.log, "anthropic", "req");
      expect(captured.code).toBe(500);
      expect(captured.body).toEqual({
        type: "error",
        error: { type: "api_error", message: "kaboom" },
      });
    });
  });

  describe("openai format", () => {
    it("UpstreamHttpError -> upstream statusCode + api_error", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, makeUpstreamError(503), reply.log, "openai", "req");
      expect(captured.code).toBe(503);
      expect(captured.body).toEqual({
        error: { message: "Upstream request failed.", type: "api_error" },
      });
    });

    it("RouteError<500 -> invalid_request_error", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, new RouteError(400, "bad"), reply.log, "openai", "req");
      expect(captured.code).toBe(400);
      expect(captured.body).toEqual({
        error: { message: "bad", type: "invalid_request_error" },
      });
    });

    it("RouteError>=500 -> api_error", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, new RouteError(500, "boom"), reply.log, "openai", "req");
      expect(captured.code).toBe(500);
      expect(captured.body).toEqual({
        error: { message: "boom", type: "api_error" },
      });
    });

    it.each([
      ["ChainInactiveError", makeChainInactiveError(), 503],
      ["ChainExhaustedError", makeChainExhaustedError(), 502],
      ["ChainBudgetExceededError", makeChainBudgetExceededError(), 504],
    ] as const)("collapses %s to api_error envelope with no chain metadata", (_label, error, status) => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, error, reply.log, "openai", "req");
      expect(captured.code).toBe(status);
      expect(captured.body).toEqual({
        error: { message: (error as Error).message, type: "api_error" },
      });
      const body = captured.body as Record<string, unknown>;
      expect(body).not.toHaveProperty("chain");
      expect(body).not.toHaveProperty("activeModels");
      expect(body).not.toHaveProperty("totalModels");
      expect(body).not.toHaveProperty("modelsTried");
      expect(body).not.toHaveProperty("attempts");
    });

    it("unknown Error -> 500 + api_error envelope", () => {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, new Error("kaboom"), reply.log, "openai", "req");
      expect(captured.code).toBe(500);
      expect(captured.body).toEqual({
        error: { message: "kaboom", type: "api_error" },
      });
    });
  });

  describe("logging severity", () => {
    it("warns for upstream errors", () => {
      const { reply } = createReplyMock();
      sendRouteError(reply, makeUpstreamError(503), reply.log, "gateway", "req");
      expect(reply.log.warn).toHaveBeenCalledTimes(1);
      expect(reply.log.error).not.toHaveBeenCalled();
    });

    it("errors for RouteError>=500", () => {
      const { reply } = createReplyMock();
      sendRouteError(reply, new RouteError(500, "boom"), reply.log, "gateway", "req");
      expect(reply.log.error).toHaveBeenCalledTimes(1);
      expect(reply.log.warn).not.toHaveBeenCalled();
    });

    it("warns for RouteError<500", () => {
      const { reply } = createReplyMock();
      sendRouteError(reply, new RouteError(400, "bad"), reply.log, "gateway", "req");
      expect(reply.log.warn).toHaveBeenCalledTimes(1);
      expect(reply.log.error).not.toHaveBeenCalled();
    });

    it("errors for unknown errors", () => {
      const { reply } = createReplyMock();
      sendRouteError(reply, new Error("kaboom"), reply.log, "gateway", "req");
      expect(reply.log.error).toHaveBeenCalledTimes(1);
    });

    it("does not log chain errors", () => {
      const { reply } = createReplyMock();
      sendRouteError(reply, makeChainInactiveError(), reply.log, "gateway", "req");
      expect(reply.log.warn).not.toHaveBeenCalled();
      expect(reply.log.error).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// requestUsesTools
// ---------------------------------------------------------------------------

describe("requestUsesTools", () => {
  it("returns true for a non-empty tools array", () => {
    expect(requestUsesTools({ tools: [{ type: "function", name: "fn" }] })).toBe(true);
  });

  it("returns false for an empty tools array", () => {
    expect(requestUsesTools({ tools: [] })).toBe(false);
  });

  it("returns true for tool_choice 'auto'", () => {
    expect(requestUsesTools({ tool_choice: "auto" })).toBe(true);
  });

  it("returns false for tool_choice 'none'", () => {
    expect(requestUsesTools({ tool_choice: "none" })).toBe(false);
  });

  it("returns false when neither tools nor tool_choice is present", () => {
    expect(requestUsesTools({})).toBe(false);
  });

  it("returns true for a named-function tool_choice object", () => {
    expect(
      requestUsesTools({ tool_choice: { type: "function", function: { name: "fn" } } }),
    ).toBe(true);
  });

  it("returns false for tool_choice undefined", () => {
    expect(requestUsesTools({ tool_choice: undefined })).toBe(false);
  });

  it("returns true when both a non-empty tools array and tool_choice 'none' are present (tools win)", () => {
    expect(requestUsesTools({ tools: [{ type: "function" }], tool_choice: "none" })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// setSseHeaders
// ---------------------------------------------------------------------------

describe("setSseHeaders", () => {
  it("sets the text/event-stream; charset=utf-8 content-type", () => {
    const { reply, captured } = createReplyMock();
    const result = setSseHeaders(reply);
    expect(captured.contentType).toBe("text/event-stream; charset=utf-8");
    // Returns the reply so it can chain.
    expect(result).toBe(reply);
  });

  it("participates in a fluent header-setting chain", () => {
    const { reply, captured } = createReplyMock();
    setSseHeaders(reply).header("cache-control", "no-cache, no-transform");
    expect(captured.contentType).toBe("text/event-stream; charset=utf-8");
  });
});

// ---------------------------------------------------------------------------
// Shared model-resolution primitives
// ---------------------------------------------------------------------------

function makeModelConfig(overrides: Partial<GatewayModelConfig> = {}): GatewayModelConfig {
  return {
    name: "default",
    upstreamModel: "default",
    baseUrl: "https://upstream.example.com",
    apiKey: "secret",
    apiKeyEnv: "API_KEY",
    ownedBy: "test",
    created: 0,
    supportsTools: false,
    supportsStreaming: true,
    inputModalities: ["text"],
    outputModalities: ["text"],
    unknownFieldMode: "warn",
    unknownFieldWindowRequests: 0,
    status: "active",
    statusReason: null,
    statusChangedAt: null,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: "0.0.0.0",
    port: 3000,
    logLevel: "warn",
    upstreamBaseUrl: "https://upstream.example.com",
    requestTimeoutMs: 30000,
    maxRetries: 2,
    maxBodySizeKb: 1024,
    healthProbeEnabled: true,
    workspace: { enabled: false },
    rateLimitRpm: 60,
    circuitBreakerFailureThreshold: 5,
    circuitBreakerCooldownMs: 30000,
    rateLimitMapMaxEntries: 10000,
    healthProbeQuorum: "all",
    models: [makeModelConfig()],
    modelChains: [],
    ...overrides,
  } as AppConfig;
}

describe("findConfiguredModel", () => {
  it("finds a model by name", () => {
    const config = makeConfig({
      models: [makeModelConfig({ name: "alpha" }), makeModelConfig({ name: "beta" })],
    });
    expect(findConfiguredModel(config, "beta")?.name).toBe("beta");
  });

  it("returns undefined on a miss (does not throw)", () => {
    const config = makeConfig();
    expect(findConfiguredModel(config, "missing")).toBeUndefined();
  });
});

describe("findChain", () => {
  it("finds a chain by name", () => {
    const chain = { name: "my-chain", models: [], timeoutMs: 1000, maxRetries: 0 };
    const config = makeConfig({ modelChains: [chain] });
    expect(findChain(config, "my-chain")).toBe(chain);
  });

  it("returns undefined on a miss (does not throw)", () => {
    const config = makeConfig();
    expect(findChain(config, "missing")).toBeUndefined();
  });
});

describe("filterActiveModels", () => {
  it("excludes only explicitly inactive models", () => {
    const config = makeConfig({
      models: [
        makeModelConfig({ name: "a", status: "active" }),
        makeModelConfig({ name: "b", status: "inactive" }),
        makeModelConfig({ name: "c", status: "active" }),
      ],
    });
    expect(filterActiveModels(config).map((m) => m.name)).toEqual(["a", "c"]);
  });
});

describe("ensureModelRuntimeReady", () => {
  it("throws when baseUrl is missing", () => {
    expect(() =>
      ensureModelRuntimeReady(makeModelConfig({ baseUrl: "" }), (m) => new Error(m)),
    ).toThrow(/missing runtime configuration/);
  });

  it("throws when apiKey is missing", () => {
    expect(() =>
      ensureModelRuntimeReady(makeModelConfig({ apiKey: undefined }), (m) => new Error(m)),
    ).toThrow(/missing runtime configuration/);
  });

  it("uses the caller-supplied error factory (preserves each surface's error class)", () => {
    expect(() =>
      ensureModelRuntimeReady(makeModelConfig({ baseUrl: "" }), (m) => new RouteError(500, m)),
    ).toThrow(RouteError);
  });

  it("does not throw when runtime configuration is present", () => {
    expect(() =>
      ensureModelRuntimeReady(makeModelConfig(), (m) => new Error(m)),
    ).not.toThrow();
  });
});
