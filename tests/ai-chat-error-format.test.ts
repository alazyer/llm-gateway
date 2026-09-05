import { describe, expect, it, vi } from "vitest";

import type { FastifyReply } from "fastify";
import { AiChatRouteError, UpstreamCircuitOpenError } from "../src/errors.js";
import { sendRouteError } from "../src/routes/error-senders.js";

// ---------------------------------------------------------------------------
// Minimal FastifyReply mock (mirrors tests/unified-error-handling.test.ts):
// records the code set, the content-type, the Retry-After header, and the body
// sent, so the ai-chat format builder can be asserted exactly without a server.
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

// The legacy ai-chat error body shape the web frontend parses field-by-field:
// { error: { code, message, retryable, requestId, retryCount, errorClass } },
// with retryAfterSeconds added ONLY on the 429 rate-limit path.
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

// ---------------------------------------------------------------------------
// "ai-chat" format builder: byte-identical legacy body for each AiChatRouteError
// category, plus the circuit-open -> upstream-unavailable 503 mapping.
// (Behavior-preservation contract — Stages A2/E2 in tasks.md.)
// ---------------------------------------------------------------------------

describe('"ai-chat" format builder', () => {
  it("sets content-type to application/json; charset=utf-8", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(reply, new AiChatRouteError(400, "VALIDATION_ERROR", "bad"), reply.log, "ai-chat", "req-1");
    expect(captured.contentType).toBe("application/json; charset=utf-8");
  });

  it("UNAUTHORIZED -> 401 legacy body, retryable false", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new AiChatRouteError(401, "UNAUTHORIZED", "Authentication is required to use Web AI Chat.", false),
      reply.log,
      "ai-chat",
      "req-auth",
    );
    expect(captured.code).toBe(401);
    expect(captured.body).toEqual({
      error: {
        code: "UNAUTHORIZED",
        message: "Authentication is required to use Web AI Chat.",
        retryable: false,
        requestId: "req-auth",
        retryCount: 0,
        errorClass: "UNAUTHORIZED",
      },
    });
  });

  it("FORBIDDEN -> 403 legacy body, retryable false", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new AiChatRouteError(403, "FORBIDDEN", "You do not have access to this chat session.", false),
      reply.log,
      "ai-chat",
      "req-403",
    );
    expect(captured.code).toBe(403);
    const body = captured.body as AiChatErrorBody;
    expect(body.error.code).toBe("FORBIDDEN");
    expect(body.error.retryable).toBe(false);
    expect(body.error.errorClass).toBe("FORBIDDEN");
    expect(body.error.retryCount).toBe(0);
    expect(body.error.requestId).toBe("req-403");
    // Non-429 bodies gain NO extra key.
    expect(body.error.retryAfterSeconds).toBeUndefined();
  });

  it("RATE_LIMITED -> 429 legacy body with retryAfterSeconds", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new AiChatRouteError(
        429,
        "RATE_LIMITED",
        "Rate limit exceeded. Please wait and retry shortly.",
        { retryable: true, retryCount: 0, errorClass: "RATE_LIMITED", retryAfterSeconds: 42 },
      ),
      reply.log,
      "ai-chat",
      "req-429",
    );
    expect(captured.code).toBe(429);
    expect(captured.body).toEqual({
      error: {
        code: "RATE_LIMITED",
        message: "Rate limit exceeded. Please wait and retry shortly.",
        retryable: true,
        requestId: "req-429",
        retryCount: 0,
        errorClass: "RATE_LIMITED",
        retryAfterSeconds: 42,
      },
    });
  });

  it("VALIDATION_ERROR -> 400 legacy body, retryable false", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new AiChatRouteError(400, "VALIDATION_ERROR", "Model `nope` is not available.", {
        retryable: false,
        errorClass: "VALIDATION_ERROR",
      }),
      reply.log,
      "ai-chat",
      "req-400",
    );
    expect(captured.code).toBe(400);
    const body = captured.body as AiChatErrorBody;
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.retryable).toBe(false);
    expect(body.error.errorClass).toBe("VALIDATION_ERROR");
    expect(body.error.retryAfterSeconds).toBeUndefined();
  });

  it("UPSTREAM_TIMEOUT -> 504 legacy body, retryable true, retryCount 2", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new AiChatRouteError(504, "UPSTREAM_UNAVAILABLE", "The model took too long to respond.", {
        retryable: true,
        retryCount: 2,
        errorClass: "UPSTREAM_UNAVAILABLE",
      }),
      reply.log,
      "ai-chat",
      "req-504",
    );
    expect(captured.code).toBe(504);
    expect(captured.body).toEqual({
      error: {
        code: "UPSTREAM_UNAVAILABLE",
        message: "The model took too long to respond.",
        retryable: true,
        requestId: "req-504",
        retryCount: 2,
        errorClass: "UPSTREAM_UNAVAILABLE",
      },
    });
  });

  it("UPSTREAM_UNAVAILABLE -> 503 legacy body, retryable true, retryCount 2", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new AiChatRouteError(503, "UPSTREAM_UNAVAILABLE", "The model is currently unavailable.", {
        retryable: true,
        retryCount: 2,
        errorClass: "UPSTREAM_UNAVAILABLE",
      }),
      reply.log,
      "ai-chat",
      "req-503",
    );
    expect(captured.code).toBe(503);
    const body = captured.body as AiChatErrorBody;
    expect(body.error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(body.error.retryable).toBe(true);
    expect(body.error.retryCount).toBe(2);
    expect(body.error.errorClass).toBe("UPSTREAM_UNAVAILABLE");
  });

  it("circuit-open (UpstreamCircuitOpenError) -> 503 upstream-unavailable legacy body + Retry-After header", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new UpstreamCircuitOpenError(7, {
        baseUrl: "https://provider.example/v1",
        upstreamSurface: "chat-completions",
        upstreamModel: "glm-5.1",
      }),
      reply.log,
      "ai-chat",
      "req-cb",
    );
    expect(captured.code).toBe(503);
    // The circuit-open category collapses to upstream-unavailable 503 in the
    // legacy envelope, preserving the frontend's existing upstream-unavailable
    // handling. The breaker cooldown advertises via the Retry-After header.
    expect(captured.retryAfter).toBe("7");
    const body = captured.body as AiChatErrorBody;
    expect(body.error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(body.error.retryable).toBe(true);
    expect(body.error.retryCount).toBe(0);
    expect(body.error.errorClass).toBe("UPSTREAM_UNAVAILABLE");
    expect(body.error.requestId).toBe("req-cb");
  });

  it("errorClass defaults to code when not specified (boolean overload)", () => {
    const { reply, captured } = createReplyMock();
    sendRouteError(
      reply,
      new AiChatRouteError(503, "UPSTREAM_UNAVAILABLE", "boom", true),
      reply.log,
      "ai-chat",
      "req-bool",
    );
    const body = captured.body as AiChatErrorBody;
    // The boolean overload sets errorClass = code and retryCount = 0.
    expect(body.error.errorClass).toBe("UPSTREAM_UNAVAILABLE");
    expect(body.error.retryable).toBe(true);
    expect(body.error.retryCount).toBe(0);
  });
});
