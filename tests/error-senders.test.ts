/**
 * Dedicated unit tests for `src/routes/error-senders.ts`.
 *
 * Coverage bar: the full format × category matrix of the unified sender —
 * `sendRouteError` must classify an error once and delegate the body to the
 * format builder matching the surface (`gateway` / `anthropic` / `openai` /
 * `ai-chat`), each producing its own wire contract. Status code, `Retry-After`
 * header, content-type reset, log severity, and exact JSON body shape are
 * pinned per scenario. Convention source: `tests/ai-chat-error-format.test.ts`
 * and `tests/unified-error-handling.test.ts` (same FastifyReply mock).
 *
 * The module has no tool-call / streaming termination logic of its own; its
 * only streaming-adjacent behavior is the content-type reset (pinned under
 * "wire hygiene"), which lets an error path send JSON after a streaming path
 * already set `text/event-stream`.
 */
import { describe, expect, it, vi } from "vitest";

import type { FastifyReply } from "fastify";
import {
  ChainBudgetExceededError,
  ChainExhaustedError,
  ChainInactiveError,
  type ChainAttempt,
} from "../src/chain-executor.js";
import {
  AiChatRouteError,
  RouteError,
  UpstreamCircuitOpenError,
} from "../src/errors.js";
import { sendRouteError } from "../src/routes/error-senders.js";
import { UpstreamHttpError, UpstreamTimeoutError } from "../src/upstream/chat-completions-client.js";

// ---------------------------------------------------------------------------
// Minimal FastifyReply mock (mirrors tests/ai-chat-error-format.test.ts):
// records the code set, the content-type, the Retry-After header, and the body
// sent, so each surface's wire contract can be asserted exactly without a
// server. The logger is mocked per-method so log-severity scenarios can be
// asserted too.
// ---------------------------------------------------------------------------

interface CapturedReply {
  code: number;
  contentType: string | undefined;
  body: unknown;
  retryAfter: string | undefined;
}

function createReplyMock(): { reply: FastifyReply; captured: CapturedReply } {
  const captured: CapturedReply = {
    code: 0,
    contentType: undefined,
    body: undefined,
    retryAfter: undefined,
  };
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
    header(name: string, value: string) {
      if (name === "Retry-After") {
        captured.retryAfter = value;
      }
      return reply;
    },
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
// Error-category fixtures — one per classification branch of `classifyError`.
// ---------------------------------------------------------------------------

function makeUpstreamError(statusCode = 503): UpstreamHttpError {
  return new UpstreamHttpError(statusCode, "Service Unavailable", "upstream body");
}

function makeUpstreamTimeoutError(): UpstreamTimeoutError {
  return new UpstreamTimeoutError("watchdog fired");
}

function makeCircuitOpenError(): UpstreamCircuitOpenError {
  return new UpstreamCircuitOpenError(30, {
    baseUrl: "https://upstream.test",
    upstreamSurface: "responses",
    upstreamModel: "test-model",
  });
}

function makeChainInactiveError(): ChainInactiveError {
  return new ChainInactiveError("my-chain", 1, 3);
}

function makeChainExhaustedError(): ChainExhaustedError {
  const attempts: ChainAttempt[] = [
    { model: "model-a", attemptIndex: 0, outcome: "retryable-error", statusCode: 503, statusText: "Service Unavailable" },
  ];
  return new ChainExhaustedError("my-chain", 1, attempts);
}

function makeChainBudgetExceededError(): ChainBudgetExceededError {
  return new ChainBudgetExceededError("my-chain");
}

function makeAiChatRouteError(): AiChatRouteError {
  return new AiChatRouteError(503, "UPSTREAM_UNAVAILABLE", "Upstream is not available.", {
    retryable: true,
    retryCount: 2,
    errorClass: "UPSTREAM_UNAVAILABLE",
  });
}

// ---------------------------------------------------------------------------
// Format dispatch: the same error must render in each surface's wire contract.
// ---------------------------------------------------------------------------

describe("sendRouteError — format dispatch", () => {
  it("gateway format renders the flat Responses-API error object", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new RouteError(400, "bad request", { foo: "bar" }), reply.log, "gateway", "req");
    expect(captured.code).toBe(400);
    expect(captured.body).toEqual({ error: "bad request", foo: "bar" });
  });

  it("anthropic format renders the { type: 'error' } envelope", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new RouteError(400, "bad request", { foo: "bar" }), reply.log, "anthropic", "req");
    expect(captured.code).toBe(400);
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: "bad request" },
    });
  });

  it("openai format renders the nested { error: { message, type } } object", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new RouteError(400, "bad request", { foo: "bar" }), reply.log, "openai", "req");
    expect(captured.code).toBe(400);
    expect(captured.body).toEqual({
      error: { message: "bad request", type: "invalid_request_error" },
    });
  });

  it("ai-chat format renders the legacy { error: { code, ... } } envelope", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new AiChatRouteError(400, "VALIDATION_ERROR", "bad request"),
      reply.log,
      "ai-chat",
      "req",
    );
    expect(captured.code).toBe(400);
    expect(captured.body).toEqual({
      error: {
        code: "VALIDATION_ERROR",
        message: "bad request",
        retryable: false,
        requestId: "req",
        retryCount: 0,
        errorClass: "VALIDATION_ERROR",
      },
    });
  });
});

// ---------------------------------------------------------------------------
// Gateway format (Responses API surface)
// ---------------------------------------------------------------------------

describe("gateway format builder", () => {
  it("UpstreamHttpError -> passthrough status + flat upstream envelope", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeUpstreamError(503), reply.log, "gateway", "req");
    expect(captured.code).toBe(503);
    expect(captured.body).toEqual({
      error: "Upstream request failed.",
      upstream: { statusCode: 503, statusText: "Service Unavailable" },
    });
  });

  it("UpstreamTimeoutError subclass -> 504 + 'Upstream Timeout' statusText", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeUpstreamTimeoutError(), reply.log, "gateway", "req");
    expect(captured.code).toBe(504);
    expect(captured.body).toEqual({
      error: "Upstream request failed.",
      upstream: { statusCode: 504, statusText: "Upstream Timeout" },
    });
  });

  it("non-standard upstream status passes through unclamped (429)", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeUpstreamError(429), reply.log, "gateway", "req");
    expect(captured.code).toBe(429);
    expect(captured.body).toEqual({
      error: "Upstream request failed.",
      upstream: { statusCode: 429, statusText: "Service Unavailable" },
    });
  });

  it("circuit-open -> 503 + Retry-After header, bare error message body", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeCircuitOpenError(), reply.log, "gateway", "req");
    expect(captured.code).toBe(503);
    expect(captured.retryAfter).toBe("30");
    expect(captured.body).toEqual({
      error: "Upstream circuit open for https://upstream.test::responses::test-model.",
    });
  });

  it("ChainInactiveError -> 503 + chain metadata", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeChainInactiveError(), reply.log, "gateway", "req");
    expect(captured.code).toBe(503);
    expect(captured.body).toEqual({
      error: 'Chain "my-chain" has no active models (1/3 active).',
      chain: "my-chain",
      activeModels: 1,
      totalModels: 3,
    });
  });

  it("ChainExhaustedError -> 502 + chain metadata incl. attempts", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeChainExhaustedError(), reply.log, "gateway", "req");
    expect(captured.code).toBe(502);
    expect(captured.body).toEqual({
      error: 'Chain "my-chain" exhausted all 1 model(s). Every model failed with a retryable error.',
      chain: "my-chain",
      modelsTried: 1,
      attempts: [
        { model: "model-a", attemptIndex: 0, outcome: "retryable-error", statusCode: 503, statusText: "Service Unavailable" },
      ],
    });
  });

  it("ChainBudgetExceededError -> 504 + chain name only", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeChainBudgetExceededError(), reply.log, "gateway", "req");
    expect(captured.code).toBe(504);
    expect(captured.body).toEqual({
      error: 'Chain "my-chain" exceeded its timeout budget.',
      chain: "my-chain",
    });
  });

  it("RouteError >= 500 -> bare error-message body", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new RouteError(500, "boom"), reply.log, "gateway", "req");
    expect(captured.code).toBe(500);
    expect(captured.body).toEqual({ error: "boom" });
  });

  it("unknown Error -> 500 + { error: message }", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new Error("kaboom"), reply.log, "gateway", "req");
    expect(captured.code).toBe(500);
    expect(captured.body).toEqual({ error: "kaboom" });
  });

  it("non-Error value -> 500 + { error: String(value) }", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, 42, reply.log, "gateway", "req");
    expect(captured.code).toBe(500);
    expect(captured.body).toEqual({ error: "42" });
  });

  it("AiChatRouteError classifies as ai-chat-route (not unknown 500) and falls back to the bare envelope", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeAiChatRouteError(), reply.log, "gateway", "req");
    expect(captured.code).toBe(503);
    expect(captured.body).toEqual({ error: "Upstream is not available." });
  });
});

// ---------------------------------------------------------------------------
// Anthropic format (Messages surface)
// ---------------------------------------------------------------------------

describe("anthropic format builder", () => {
  it("UpstreamHttpError -> passthrough status + api_error envelope with fixed message", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeUpstreamError(502), reply.log, "anthropic", "req");
    expect(captured.code).toBe(502);
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "api_error", message: "Upstream request failed." },
    });
  });

  it("UpstreamTimeoutError subclass -> 504 + api_error envelope", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeUpstreamTimeoutError(), reply.log, "anthropic", "req");
    expect(captured.code).toBe(504);
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "api_error", message: "Upstream request failed." },
    });
  });

  it("circuit-open -> 503 + Retry-After, collapses to api_error with the breaker message", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeCircuitOpenError(), reply.log, "anthropic", "req");
    expect(captured.code).toBe(503);
    expect(captured.retryAfter).toBe("30");
    expect(captured.body).toEqual({
      type: "error",
      error: {
        type: "api_error",
        message: "Upstream circuit open for https://upstream.test::responses::test-model.",
      },
    });
  });

  it("ChainInactiveError -> 503 api_error, no chain metadata leaks", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeChainInactiveError(), reply.log, "anthropic", "req");
    expect(captured.code).toBe(503);
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "api_error", message: 'Chain "my-chain" has no active models (1/3 active).' },
    });
  });

  it("ChainExhaustedError -> 502 api_error, no chain metadata leaks", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeChainExhaustedError(), reply.log, "anthropic", "req");
    expect(captured.code).toBe(502);
    expect(captured.body).toEqual({
      type: "error",
      error: {
        type: "api_error",
        message: 'Chain "my-chain" exhausted all 1 model(s). Every model failed with a retryable error.',
      },
    });
  });

  it("ChainBudgetExceededError -> 504 api_error, chain name only in message", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeChainBudgetExceededError(), reply.log, "anthropic", "req");
    expect(captured.code).toBe(504);
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "api_error", message: 'Chain "my-chain" exceeded its timeout budget.' },
    });
  });

  it("RouteError < 500 -> invalid_request_error", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new RouteError(400, "bad"), reply.log, "anthropic", "req");
    expect(captured.code).toBe(400);
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: "bad" },
    });
  });

  it("RouteError >= 500 -> api_error", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new RouteError(500, "boom"), reply.log, "anthropic", "req");
    expect(captured.code).toBe(500);
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "api_error", message: "boom" },
    });
  });

  it("RouteError details are NOT leaked into the anthropic envelope", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new RouteError(400, "bad request", { foo: "bar" }),
      reply.log,
      "anthropic",
      "req",
    );
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: "bad request" },
    });
  });

  it("unknown Error -> 500 api_error envelope", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new Error("kaboom"), reply.log, "anthropic", "req");
    expect(captured.code).toBe(500);
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "api_error", message: "kaboom" },
    });
  });

  it("AiChatRouteError -> its own status + api_error envelope with its message", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeAiChatRouteError(), reply.log, "anthropic", "req");
    expect(captured.code).toBe(503);
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "api_error", message: "Upstream is not available." },
    });
  });
});

// ---------------------------------------------------------------------------
// OpenAI format (Chat Completions surface)
// ---------------------------------------------------------------------------

describe("openai format builder", () => {
  it("UpstreamHttpError -> passthrough status + nested api_error", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeUpstreamError(502), reply.log, "openai", "req");
    expect(captured.code).toBe(502);
    expect(captured.body).toEqual({
      error: { message: "Upstream request failed.", type: "api_error" },
    });
  });

  it("UpstreamTimeoutError subclass -> 504 + nested api_error", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeUpstreamTimeoutError(), reply.log, "openai", "req");
    expect(captured.code).toBe(504);
    expect(captured.body).toEqual({
      error: { message: "Upstream request failed.", type: "api_error" },
    });
  });

  it("circuit-open -> 503 + Retry-After, collapses to nested api_error", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeCircuitOpenError(), reply.log, "openai", "req");
    expect(captured.code).toBe(503);
    expect(captured.retryAfter).toBe("30");
    expect(captured.body).toEqual({
      error: {
        message: "Upstream circuit open for https://upstream.test::responses::test-model.",
        type: "api_error",
      },
    });
  });

  it("ChainInactiveError -> 503 api_error, no chain metadata leaks", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeChainInactiveError(), reply.log, "openai", "req");
    expect(captured.code).toBe(503);
    expect(captured.body).toEqual({
      error: { message: 'Chain "my-chain" has no active models (1/3 active).', type: "api_error" },
    });
  });

  it("RouteError < 500 -> invalid_request_error", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new RouteError(400, "bad"), reply.log, "openai", "req");
    expect(captured.code).toBe(400);
    expect(captured.body).toEqual({
      error: { message: "bad", type: "invalid_request_error" },
    });
  });

  it("RouteError >= 500 -> api_error", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new RouteError(500, "boom"), reply.log, "openai", "req");
    expect(captured.code).toBe(500);
    expect(captured.body).toEqual({
      error: { message: "boom", type: "api_error" },
    });
  });

  it("unknown Error -> 500 nested api_error", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new Error("kaboom"), reply.log, "openai", "req");
    expect(captured.code).toBe(500);
    expect(captured.body).toEqual({
      error: { message: "kaboom", type: "api_error" },
    });
  });

  it("AiChatRouteError -> its own status + nested api_error fallback", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeAiChatRouteError(), reply.log, "openai", "req");
    expect(captured.code).toBe(503);
    expect(captured.body).toEqual({
      error: { message: "Upstream is not available.", type: "api_error" },
    });
  });
});

// ---------------------------------------------------------------------------
// ai-chat format (Web AI Chat surface) — legacy envelope, parsed field-by-field
// by the frontend, so key presence/absence is load-bearing.
// ---------------------------------------------------------------------------

interface AiChatErrorBody {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    requestId?: string;
    retryCount: number;
    errorClass: string;
    retryAfterSeconds?: number;
  };
}

describe("ai-chat format builder", () => {
  it("AiChatRouteError -> legacy body with the error's own fields verbatim", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeAiChatRouteError(), reply.log, "ai-chat", "req-1");
    expect(captured.code).toBe(503);
    expect(captured.body).toEqual({
      error: {
        code: "UPSTREAM_UNAVAILABLE",
        message: "Upstream is not available.",
        retryable: true,
        requestId: "req-1",
        retryCount: 2,
        errorClass: "UPSTREAM_UNAVAILABLE",
      },
    });
  });

  it("omits requestId from the body when not provided", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeAiChatRouteError(), reply.log, "ai-chat");
    const body = captured.body as AiChatErrorBody;
    expect(body.error.requestId).toBeUndefined();
  });

  it("429 rate-limit path adds retryAfterSeconds to the legacy body", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new AiChatRouteError(429, "RATE_LIMITED", "Rate limit exceeded.", {
        retryable: true,
        retryCount: 0,
        errorClass: "RATE_LIMITED",
        retryAfterSeconds: 42,
      }),
      reply.log,
      "ai-chat",
      "req-429",
    );
    expect(captured.code).toBe(429);
    expect(captured.body).toEqual({
      error: {
        code: "RATE_LIMITED",
        message: "Rate limit exceeded.",
        retryable: true,
        requestId: "req-429",
        retryCount: 0,
        errorClass: "RATE_LIMITED",
        retryAfterSeconds: 42,
      },
    });
  });

  it("non-429 body has NO retryAfterSeconds key at all (byte-identical legacy shape)", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeAiChatRouteError(), reply.log, "ai-chat", "req");
    const body = captured.body as AiChatErrorBody;
    // toStrictEqual distinguishes an undefined-valued key from an absent one,
    // so this pins exact key presence, not just values.
    expect(body.error).toStrictEqual({
      code: "UPSTREAM_UNAVAILABLE",
      message: "Upstream is not available.",
      retryable: true,
      requestId: "req",
      retryCount: 2,
      errorClass: "UPSTREAM_UNAVAILABLE",
    });
  });

  it("boolean options overload -> retryable from the flag, retryCount 0, errorClass = code", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new AiChatRouteError(401, "UNAUTHORIZED", "Authentication is required.", true),
      reply.log,
      "ai-chat",
      "req-auth",
    );
    expect(captured.code).toBe(401);
    expect(captured.body).toEqual({
      error: {
        code: "UNAUTHORIZED",
        message: "Authentication is required.",
        retryable: true,
        requestId: "req-auth",
        retryCount: 0,
        errorClass: "UNAUTHORIZED",
      },
    });
  });

  it("circuit-open -> 503 upstream-unavailable envelope (retryable) + Retry-After header", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeCircuitOpenError(), reply.log, "ai-chat", "req");
    expect(captured.code).toBe(503);
    expect(captured.retryAfter).toBe("30");
    expect(captured.body).toEqual({
      error: {
        code: "UPSTREAM_UNAVAILABLE",
        message: "Upstream circuit open for https://upstream.test::responses::test-model.",
        retryable: true,
        requestId: "req",
        retryCount: 0,
        errorClass: "UPSTREAM_UNAVAILABLE",
      },
    });
  });

  it("RouteError reaching the ai-chat sender -> misuse fallback: own status, non-retryable UPSTREAM_UNAVAILABLE", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new RouteError(404, "not found"), reply.log, "ai-chat", "req");
    expect(captured.code).toBe(404);
    expect(captured.body).toEqual({
      error: {
        code: "UPSTREAM_UNAVAILABLE",
        message: "not found",
        retryable: false,
        requestId: "req",
        retryCount: 0,
        errorClass: "UPSTREAM_UNAVAILABLE",
      },
    });
  });

  it("non-Error value -> misuse fallback with 500 and the stringified message", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, "string failure", reply.log, "ai-chat", "req");
    expect(captured.code).toBe(500);
    expect(captured.body).toEqual({
      error: {
        code: "UPSTREAM_UNAVAILABLE",
        message: "string failure",
        retryable: false,
        requestId: "req",
        retryCount: 0,
        errorClass: "UPSTREAM_UNAVAILABLE",
      },
    });
  });
});

// ---------------------------------------------------------------------------
// unknown_field_mode enforce path: the Responses-surface policy throws
// RouteError(400, ..., { unknown_fields }) — the sender must surface the 400
// with the field-level detail per surface contract.
// ---------------------------------------------------------------------------

describe("unknown_field_mode enforce path (RouteError with unknown_fields details)", () => {
  const enforceError = (): RouteError =>
    new RouteError(400, "Unknown /responses fields.", { unknown_fields: ["bogus_field"] });

  it("gateway format -> 400 with unknown_fields spread at the top level", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, enforceError(), reply.log, "gateway", "req");
    expect(captured.code).toBe(400);
    expect(captured.body).toEqual({
      error: "Unknown /responses fields.",
      unknown_fields: ["bogus_field"],
    });
  });

  it("anthropic format -> 400 invalid_request_error without field detail", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, enforceError(), reply.log, "anthropic", "req");
    expect(captured.code).toBe(400);
    expect(captured.body).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: "Unknown /responses fields." },
    });
  });

  it("openai format -> 400 invalid_request_error without field detail", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, enforceError(), reply.log, "openai", "req");
    expect(captured.code).toBe(400);
    expect(captured.body).toEqual({
      error: { message: "Unknown /responses fields.", type: "invalid_request_error" },
    });
  });
});

// ---------------------------------------------------------------------------
// Wire hygiene: content-type reset, Retry-After scoping, fluent return.
// ---------------------------------------------------------------------------

describe("wire hygiene", () => {
  it("resets content-type to application/json; charset=utf-8 for every format", () => {
    for (const format of ["gateway", "anthropic", "openai", "ai-chat"] as const) {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, new RouteError(400, "x"), reply.log, format, "req");
      expect(captured.contentType).toBe("application/json; charset=utf-8");
    }
  });

  it("sets Retry-After ONLY on the circuit-open category", () => {
    const errors: Array<[string, unknown]> = [
      ["upstream", makeUpstreamError()],
      ["chain-inactive", makeChainInactiveError()],
      ["chain-exhausted", makeChainExhaustedError()],
      ["chain-budget-exceeded", makeChainBudgetExceededError()],
      ["route", new RouteError(400, "bad")],
      ["ai-chat-route", makeAiChatRouteError()],
      ["unknown", new Error("kaboom")],
    ];
    for (const [label, error] of errors) {
      const { reply, captured } = createReplyMock();
      sendRouteError(reply, error, reply.log, "gateway", "req");
      expect(captured.retryAfter, `Retry-After set for ${label}`).toBeUndefined();
    }
  });

  it("returns the reply instance so callers can stay fluent", () => {
    const { reply } = createReplyMock();
    const returned = sendRouteError(reply, new Error("kaboom"), reply.log, "gateway", "req");
    expect(returned).toBe(reply);
  });
});

// ---------------------------------------------------------------------------
// Log severity: the original senders' severities are part of the contract.
// Chain and ai-chat-route categories are deliberately silent (the original
// senders never logged them).
// ---------------------------------------------------------------------------

describe("logging severity", () => {
  it("warns for upstream errors with statusCode + statusText", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, makeUpstreamError(503), reply.log, "gateway", "req");
    expect(reply.log.warn).toHaveBeenCalledWith(
      { requestId: "req", statusClass: "5xx", outcome: "upstream_error", statusCode: 503, statusText: "Service Unavailable" },
      "Upstream API request failed.",
    );
    expect(reply.log.error).not.toHaveBeenCalled();
    expect(captured.code).toBe(503);
  });

  it("warns for circuit-open with the remaining cooldown", () => {
    const { reply } = createReplyMock();
    sendRouteError(reply, makeCircuitOpenError(), reply.log, "gateway", "req");
    expect(reply.log.warn).toHaveBeenCalledWith(
      { requestId: "req", statusClass: "5xx", outcome: "circuit_open", statusCode: 503, retryAfterSeconds: 30 },
      "Upstream circuit open — request short-circuited.",
    );
    expect(reply.log.error).not.toHaveBeenCalled();
  });

  it("warns for RouteError < 500 and errors for RouteError >= 500", () => {
    const warnMock = createReplyMock();
    sendRouteError(warnMock.reply, new RouteError(400, "bad", { foo: "bar" }), warnMock.reply.log, "gateway", "req");
    expect(warnMock.reply.log.warn).toHaveBeenCalledWith(
      { requestId: "req", statusClass: "4xx", statusCode: 400, details: { foo: "bar" } },
      "bad",
    );

    const errorMock = createReplyMock();
    sendRouteError(errorMock.reply, new RouteError(500, "boom"), errorMock.reply.log, "gateway", "req");
    expect(errorMock.reply.log.error).toHaveBeenCalledWith(
      { requestId: "req", statusClass: "5xx", statusCode: 500, details: undefined },
      "boom",
    );
    expect(errorMock.reply.log.warn).not.toHaveBeenCalled();
  });

  it("errors for unknown errors with the 'Unhandled gateway error.' line", () => {
    const { reply } = createReplyMock();
    sendRouteError(reply, new Error("kaboom"), reply.log, "gateway", "req");
    expect(reply.log.error).toHaveBeenCalledWith(
      { requestId: "req", statusClass: "5xx", error: "kaboom" },
      "Unhandled gateway error.",
    );
    expect(reply.log.warn).not.toHaveBeenCalled();
  });

  it("never logs chain errors (original senders were silent)", () => {
    for (const error of [
      makeChainInactiveError(),
      makeChainExhaustedError(),
      makeChainBudgetExceededError(),
    ]) {
      const { reply } = createReplyMock();
      sendRouteError(reply, error, reply.log, "gateway", "req");
      expect(reply.log.warn).not.toHaveBeenCalled();
      expect(reply.log.error).not.toHaveBeenCalled();
    }
  });

  it("never logs ai-chat-route errors (the legacy sender was silent)", () => {
    const { reply } = createReplyMock();
    sendRouteError(reply, makeAiChatRouteError(), reply.log, "ai-chat", "req");
    expect(reply.log.warn).not.toHaveBeenCalled();
    expect(reply.log.error).not.toHaveBeenCalled();
  });
});
