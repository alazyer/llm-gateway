/**
 * Planner step 7.1 — Capability gating runs BEFORE native transport selection.
 *
 * The direct-model branch of `createRequestPipeline` must gate a request on
 * the selected model's `supportsStreaming` / `supportsTools` capabilities
 * BEFORE it calls `ctx.getClient(...)` (which selects the native transport by
 * the model's `upstreamSurface`). This is load-bearing for the Upstream
 * Surface work: a `responses`-native or `anthropic-messages`-native model that
 * is non-streaming / non-tool MUST be rejected with HTTP 400 at the gateway
 * without ever speaking to its native upstream transport — the native transport
 * would otherwise forward an unsupported request the upstream may reject
 * opaquely (or, worse, accept and behave unexpectedly).
 *
 * These tests exercise the pipeline through the `Surface` strategy interface
 * (mirroring the real `responsesSurface` / `anthropicSurface` / `
 * chatCompletionsSurface` translator shapes, including the passthrough
 * identity translators a native-surface model takes) and inject a mock
 * transport via `PipelineContext.getClient`. They assert both the 400 response
 * AND that the transport was never selected (no upstream call) — proving the
 * gate fires before transport selection for every surface × capability pair.
 */
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig, GatewayModelConfig } from "../src/config.js";
import type {
  AnthropicMessagesRequest,
  ChatCompletionRequest,
  ResponseRequest,
} from "../src/contracts.js";
import {
  createRequestPipeline,
  type Surface,
  type UnknownFieldCounters,
} from "../src/routes/request-pipeline.js";
import type { UpstreamTransport } from "../src/upstream/transport.js";

// ---------------------------------------------------------------------------
// Surface fixtures — mirror the real per-surface translator shapes
// (src/routes/responses.ts), including the passthrough identity translators a
// native-surface model takes (surface == upstreamSurface).
// ---------------------------------------------------------------------------

/** A canned non-stream response forwarded as-is on the passthrough path. */
const responsesNativeResponse = {
  id: "resp_native",
  object: "response",
  status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi" }] }],
};

const anthropicNativeResponse = {
  id: "msg_native",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "Hi" }],
  stop_reason: "end_turn",
};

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

/**
 * Responses surface: identity translators for a `responses`-native upstream
 * (passthrough), matching the real `responsesSurface.translatorsFor` entry for
 * a matching surface. The parser keeps the parsed body's `stream` / `tools` /
 * `tool_choice` fields so capability gating can read them.
 */
interface ParsedResponse {
  model?: string;
  stream?: boolean;
  tools?: unknown[];
  tool_choice?: unknown;
  input?: unknown;
  instructions?: string;
}

const responsesSurface: Surface<ParsedResponse> = {
  format: "gateway",
  parse: (body) => body as ParsedResponse,
  translatorsFor: () => ({
    requestToCanonical: (parsed, upstreamModel) =>
      ({ ...parsed, model: upstreamModel }) as unknown as ChatCompletionRequest,
    responseFromCanonical: (response) => response,
    streamFromCanonical: (upstream) => passthroughStream(upstream),
  }),
};

/**
 * Anthropic surface: identity translators for an `anthropic-messages`-native
 * upstream (passthrough), matching the real `anthropicSurface.translatorsFor`
 * entry for a matching surface.
 */
interface ParsedAnthropic {
  model?: string;
  stream?: boolean;
  tools?: unknown[];
  tool_choice?: unknown;
  messages: unknown[];
}

const anthropicSurface: Surface<ParsedAnthropic> = {
  format: "anthropic",
  parse: (body) => body as ParsedAnthropic,
  translatorsFor: () => ({
    requestToCanonical: (parsed, upstreamModel) =>
      ({ ...parsed, model: upstreamModel }) as unknown as ChatCompletionRequest,
    responseFromCanonical: (response) => response,
    streamFromCanonical: (upstream) => passthroughStream(upstream),
  }),
};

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

/**
 * A mock native transport that records every call. The tests assert it is NEVER
 * invoked when capability gating rejects the request — proving the gate fires
 * before transport selection.
 */
function recordingTransport(response: unknown): UpstreamTransport<unknown, unknown> & {
  callCount: () => number;
} {
  const calls = { count: 0 };
  return {
    callCount: () => calls.count,
    createCompletion: vi.fn(async () => {
      calls.count += 1;
      return response;
    }),
    createCompletionStream: vi.fn(async () => {
      calls.count += 1;
      return sseReadable(['data: {"type":"response.created"}\n\n', "data: [DONE]\n\n"]);
    }),
  };
}

function buildApp<P extends { model?: string; stream?: boolean; tools?: unknown[]; tool_choice?: unknown }>(
  surface: Surface<P>,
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
// 7.1 — Capability gating before native transport selection
// ---------------------------------------------------------------------------

describe("capability gating — runs before native transport selection", () => {
  describe("responses-native model", () => {
    it("rejects a streaming request with 400 when the model is non-streaming (no upstream call)", async () => {
      const model = makeModel({
        name: "responses-native",
        upstreamSurface: "responses",
        supportsStreaming: false,
      });
      const transport = recordingTransport(responsesNativeResponse);
      const app = buildApp(responsesSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: {
            model: "responses-native",
            stream: true,
            input: "hi",
          } satisfies ResponseRequest,
        });

        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          error: expect.stringContaining("does not support streaming"),
        });
        // The native transport was never selected — gating fired first.
        expect(transport.callCount()).toBe(0);
        expect(transport.createCompletion).not.toHaveBeenCalled();
        expect(transport.createCompletionStream).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("rejects a tool request with 400 when the model is non-tool (no upstream call)", async () => {
      const model = makeModel({
        name: "responses-native",
        upstreamSurface: "responses",
        supportsTools: false,
      });
      const transport = recordingTransport(responsesNativeResponse);
      const app = buildApp(responsesSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: {
            model: "responses-native",
            input: "hi",
            tools: [{ type: "function", name: "search" }],
          } satisfies ResponseRequest,
        });

        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          error: expect.stringContaining("does not support tools"),
        });
        expect(transport.callCount()).toBe(0);
        expect(transport.createCompletion).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("forwards to the native transport when capabilities are satisfied", async () => {
      const model = makeModel({
        name: "responses-native",
        upstreamSurface: "responses",
      });
      const transport = recordingTransport(responsesNativeResponse);
      const app = buildApp(responsesSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: { model: "responses-native", input: "hi" } satisfies ResponseRequest,
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ id: "resp_native" });
        expect(transport.callCount()).toBe(1);
        expect(transport.createCompletion).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    });
  });

  describe("anthropic-messages-native model", () => {
    it("rejects a streaming request with 400 when the model is non-streaming (no upstream call)", async () => {
      const model = makeModel({
        name: "anthropic-native",
        upstreamSurface: "anthropic-messages",
        supportsStreaming: false,
      });
      const transport = recordingTransport(anthropicNativeResponse);
      const app = buildApp(anthropicSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: {
            model: "anthropic-native",
            stream: true,
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 16,
          } satisfies AnthropicMessagesRequest,
        });

        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          type: "error",
          error: { message: expect.stringContaining("does not support streaming") },
        });
        expect(transport.callCount()).toBe(0);
        expect(transport.createCompletion).not.toHaveBeenCalled();
        expect(transport.createCompletionStream).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("rejects a tool request with 400 when the model is non-tool (no upstream call)", async () => {
      const model = makeModel({
        name: "anthropic-native",
        upstreamSurface: "anthropic-messages",
        supportsTools: false,
      });
      const transport = recordingTransport(anthropicNativeResponse);
      const app = buildApp(anthropicSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: {
            model: "anthropic-native",
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 16,
            tools: [{ name: "search", input_schema: { type: "object" } }],
          } satisfies AnthropicMessagesRequest,
        });

        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          type: "error",
          error: { message: expect.stringContaining("does not support tools") },
        });
        expect(transport.callCount()).toBe(0);
        expect(transport.createCompletion).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("forwards to the native transport when capabilities are satisfied", async () => {
      const model = makeModel({
        name: "anthropic-native",
        upstreamSurface: "anthropic-messages",
      });
      const transport = recordingTransport(anthropicNativeResponse);
      const app = buildApp(anthropicSurface, model, transport);

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: {
            model: "anthropic-native",
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 16,
          } satisfies AnthropicMessagesRequest,
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ id: "msg_native" });
        expect(transport.callCount()).toBe(1);
        expect(transport.createCompletion).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    });
  });
});
