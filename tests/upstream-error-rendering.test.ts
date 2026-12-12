/**
 * Planner step 7.3 — Upstream errors render in the CLIENT surface's format.
 *
 * A native transport (`ResponsesClient` / `MessagesClient` /
 * `ChatCompletionsClient`) maps its SDK errors to the shared
 * `UpstreamHttpError` / `UpstreamTimeoutError` hierarchy. The pipeline's
 * `catch` (`request-pipeline.ts`) routes that error through `sendRouteError`
 * using the CLIENT surface's `format` — NOT the upstream surface's. So a
 * request arriving on surface A, served by a model whose `upstreamSurface`
 * is B, surfaces an upstream failure in A's error envelope.
 *
 * This is load-bearing for the Upstream Surface work: the diagonal
 * (cross-surface) and passthrough (matching-surface) pairs alike MUST keep the
 * client-facing error contract stable regardless of which native transport
 * actually failed upstream. `UpstreamTimeoutError` is a subclass of
 * `UpstreamHttpError` with `statusCode = 504`, so it is classified and
 * rendered through the same `sendRouteError` path.
 *
 * These tests inject a mock native transport that throws the shared error
 * hierarchy and assert the rendered response body matches each client
 * surface's format builder (`gateway` / `anthropic` / `openai`).
 */
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig, GatewayModelConfig } from "../src/config.js";
import type { ChatCompletionRequest } from "../src/contracts.js";
import {
  createRequestPipeline,
  type Surface,
  type UnknownFieldCounters,
} from "../src/routes/request-pipeline.js";
import {
  UpstreamHttpError,
  UpstreamTimeoutError,
  type UpstreamTransport,
} from "../src/upstream/transport.js";

// ---------------------------------------------------------------------------
// Surface fixtures — three surfaces whose `format` is the only thing that
// varies (the error-rendering path reads `surface.format` alone). Identity
// passthrough translators so the request reaches the transport unmodified.
// ---------------------------------------------------------------------------

interface ParsedRequest {
  model?: string;
  stream?: boolean;
  tools?: unknown[];
  tool_choice?: unknown;
  messages?: unknown;
  input?: unknown;
}

function sseReadable(frames: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
}

async function* passthroughStream(
  upstream: ReadableStream<Uint8Array>,
): AsyncIterable<string | Uint8Array> {
  const decoder = new TextDecoder();
  for await (const chunk of upstream as unknown as AsyncIterable<Uint8Array>) {
    yield decoder.decode(chunk, { stream: true });
  }
  yield decoder.decode();
}

function identitySurface(format: "gateway" | "anthropic" | "openai"): Surface<ParsedRequest> {
  return {
    format,
    parse: (body) => body as ParsedRequest,
    translatorsFor: () => ({
      requestToCanonical: (parsed, upstreamModel) =>
        ({ ...parsed, model: upstreamModel }) as unknown as ChatCompletionRequest,
      responseFromCanonical: (response) => response,
      streamFromCanonical: (upstream) => passthroughStream(upstream),
    }),
  };
}

const responsesSurface = identitySurface("gateway");
const anthropicSurface = identitySurface("anthropic");
const chatCompletionsSurface = identitySurface("openai");

// ---------------------------------------------------------------------------
// Config + transport harness
// ---------------------------------------------------------------------------

function makeModel(
  overrides: Partial<GatewayModelConfig>,
): GatewayModelConfig {
  return {
    name: "native-model",
    upstreamModel: "native-model-upstream",
    baseUrl: "https://provider.example/v1",
    apiKey: "secret-key",
    apiKeyEnv: "PROVIDER_KEY",
    ownedBy: "native",
    created: 1_718_000_000,
    supportsTools: true,
    supportsStreaming: true,
    inputModalities: ["text"],
    outputModalities: ["text"],
    unknownFieldMode: "warn",
    unknownFieldWindowRequests: 100,
    maxInputTokens: null,
    upstreamSurface: "chat-completions",
    status: "active",
    statusReason: "Seeded",
    statusChangedAt: 1_718_000_000,
    ...overrides,
  };
}

function makeConfig(model: GatewayModelConfig): AppConfig {
  return {
    host: "127.0.0.1",
    port: 3001,
    logLevel: "silent",
    upstreamBaseUrl: "https://provider.example/v1",
    defaultModel: model.name,
    requestTimeoutMs: 30_000,
    maxRetries: 0,
    maxBodySizeKb: 1024,
    healthProbeEnabled: false,
    models: [model],
  };
}

/** A mock native transport that throws a given shared-hierarchy error. */
function throwingTransport(
  error: unknown,
  mode: "non-stream" | "stream" = "non-stream",
): UpstreamTransport<unknown, unknown> {
  if (mode === "stream") {
    return {
      createCompletion: vi.fn(async () => {
        throw error;
      }),
      createCompletionStream: vi.fn(async () => {
        throw error;
      }),
    };
  }
  return {
    createCompletion: vi.fn(async () => {
      throw error;
    }),
    createCompletionStream: vi.fn(async () => {
      throw error;
    }),
  };
}

function buildApp(
  surface: Surface<ParsedRequest>,
  model: GatewayModelConfig,
  transport: UpstreamTransport<unknown, unknown>,
): FastifyInstance {
  const app = Fastify({ logger: false });
  const pipeline = createRequestPipeline({
    config: makeConfig(model),
    log: app.log,
    getClient: () => transport,
    unknownFieldCounters: new Map<string, UnknownFieldCounters>(),
  });
  app.post("/", async (request: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => {
    return pipeline.handle(surface, request, reply);
  });
  return app;
}

// ---------------------------------------------------------------------------
// 7.3 — Upstream errors render in the CLIENT surface's format
// ---------------------------------------------------------------------------

describe("upstream error rendering — native transport errors surface in the client surface's format", () => {
  describe("UpstreamHttpError (non-stream)", () => {
    it("renders in the gateway (Responses) format for a responses-client → responses-native request", async () => {
      const model = makeModel({ name: "r-native", upstreamSurface: "responses" });
      const transport = throwingTransport(
        new UpstreamHttpError(502, "Bad Gateway", '{"error":"upstream broke"}'),
      );
      const app = buildApp(responsesSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: { model: "r-native", input: "hi" },
        });

        expect(response.statusCode).toBe(502);
        // Gateway (Responses) format: top-level `error` string + `upstream`.
        expect(response.json()).toMatchObject({
          error: "Upstream request failed.",
          upstream: { statusCode: 502, statusText: "Bad Gateway" },
        });
      } finally {
        await app.close();
      }
    });

    it("renders in the anthropic format for an anthropic-client → anthropic-native request", async () => {
      const model = makeModel({ name: "a-native", upstreamSurface: "anthropic-messages" });
      const transport = throwingTransport(
        new UpstreamHttpError(503, "Service Unavailable", '{"error":"upstream broke"}'),
      );
      const app = buildApp(anthropicSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: { model: "a-native", messages: [{ role: "user", content: "hi" }] },
        });

        expect(response.statusCode).toBe(503);
        // Anthropic format: `type: "error"` + nested `error` object.
        expect(response.json()).toMatchObject({
          type: "error",
          error: { type: "api_error", message: "Upstream request failed." },
        });
      } finally {
        await app.close();
      }
    });

    it("renders in the openai format for a chat-completions-client → chat-completions-native request", async () => {
      const model = makeModel({ name: "c-native", upstreamSurface: "chat-completions" });
      const transport = throwingTransport(
        new UpstreamHttpError(500, "Internal Server Error", '{"error":"upstream broke"}'),
      );
      const app = buildApp(chatCompletionsSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: { model: "c-native", messages: [{ role: "user", content: "hi" }] },
        });

        expect(response.statusCode).toBe(500);
        // OpenAI format: `error` object with `message` + `type`.
        expect(response.json()).toMatchObject({
          error: { message: "Upstream request failed.", type: "api_error" },
        });
      } finally {
        await app.close();
      }
    });
  });

  describe("UpstreamTimeoutError (subclass, 504)", () => {
    it("renders as 504 in the client surface's format (gateway)", async () => {
      const model = makeModel({ name: "r-native", upstreamSurface: "responses" });
      const transport = throwingTransport(
        new UpstreamTimeoutError('{"message":"stream stalled"}'),
      );
      const app = buildApp(responsesSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: { model: "r-native", input: "hi" },
        });

        expect(response.statusCode).toBe(504);
        expect(response.json()).toMatchObject({
          error: "Upstream request failed.",
          upstream: { statusCode: 504, statusText: "Upstream Timeout" },
        });
      } finally {
        await app.close();
      }
    });

    it("renders as 504 in the client surface's format (anthropic)", async () => {
      const model = makeModel({ name: "a-native", upstreamSurface: "anthropic-messages" });
      const transport = throwingTransport(
        new UpstreamTimeoutError('{"message":"stream stalled"}'),
      );
      const app = buildApp(anthropicSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: { model: "a-native", messages: [{ role: "user", content: "hi" }] },
        });

        expect(response.statusCode).toBe(504);
        expect(response.json()).toMatchObject({
          type: "error",
          error: { type: "api_error", message: "Upstream request failed." },
        });
      } finally {
        await app.close();
      }
    });
  });

  describe("streaming errors render in the client surface's format", () => {
    it("renders a stream-path UpstreamHttpError in the openai format", async () => {
      const model = makeModel({ name: "c-native", upstreamSurface: "chat-completions" });
      const transport = throwingTransport(
        new UpstreamHttpError(429, "Too Many Requests", '{"error":"rate limited"}'),
        "stream",
      );
      const app = buildApp(chatCompletionsSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: { model: "c-native", stream: true, messages: [{ role: "user", content: "hi" }] },
        });

        // A stream-path upstream error thrown before the stream is
        // established surfaces through the catch → sendRouteError.
        expect(response.statusCode).toBe(429);
        expect(response.json()).toMatchObject({
          error: { message: "Upstream request failed.", type: "api_error" },
        });
        // Content-type reset to JSON (not text/event-stream).
        expect(response.headers["content-type"]).toContain("application/json");
      } finally {
        await app.close();
      }
    });
  });
});
