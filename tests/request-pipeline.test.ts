/**
 * Phase 3: Unit tests for the request pipeline.
 *
 * These tests exercise `pipeline.handle(...)` directly through the `Surface`
 * strategy interface — the pipeline's test surface — using a mock
 * `ChatCompletionsTransport` injected via `PipelineContext.getClient`. They do
 * NOT spin up the full route plugin or the OpenAI SDK; they prove the
 * pipeline's branch structure (copilot-proxy → chain → direct-model),
 * capability gating, SSE framing, and the two surface-specific hooks
 * (handleUnknownFields, onStream406) are reachable and correct through the
 * interface alone.
 *
 * The existing route/translation/resilience integration tests remain the
 * behavior-preservation gate; these tests add focused coverage of the pipeline
 * seam itself (the testability payoff of the extraction).
 */
import { Readable } from "node:stream";

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig, GatewayModelConfig } from "../src/config.js";
import {
  createRequestPipeline,
  type Surface,
  type UnknownFieldCounters,
} from "../src/routes/request-pipeline.js";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
} from "../src/contracts.js";
import {
  UpstreamHttpError,
  type ChatCompletionsTransport,
} from "../src/upstream/chat-completions-client.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const model: GatewayModelConfig = {
  name: "glm-5.1",
  upstreamModel: "glm-5.1-upstream",
  baseUrl: "https://provider.example/v1",
  apiKey: "secret-key",
  apiKeyEnv: "GLM_KEY",
  ownedBy: "zhipu",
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
};

const config: AppConfig = {
  host: "127.0.0.1",
  port: 3001,
  logLevel: "silent",
  upstreamBaseUrl: "https://provider.example/v1",
  defaultModel: "glm-5.1",
  requestTimeoutMs: 30_000,
  maxRetries: 0,
  maxBodySizeKb: 1024,
  healthProbeEnabled: false,
  models: [model],
};

/** A canned Chat Completions non-stream response. */
function chatCompletionResponse(): ChatCompletionResponse {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1_718_000_000,
    model: "glm-5.1-upstream",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "Hello from upstream" },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 },
  };
}

/** Build a ReadableStream<Uint8Array> of canned OpenAI SSE chunks. */
function sseStream(frames: string[]): ReadableStream<Uint8Array> {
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

const STREAM_FRAMES = [
  'data: {"id":"chatcmpl-s","object":"chat.completion.chunk","created":1718000000,"model":"glm-5.1-upstream","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n',
  "data: [DONE]\n\n",
];

/** A fake transport: returns canned non-stream / stream responses. */
function fakeTransport(opts?: {
  response?: ChatCompletionResponse;
  stream?: ReadableStream<Uint8Array>;
  createCompletionStream?: ChatCompletionsTransport["createCompletionStream"];
  createCompletion?: ChatCompletionsTransport["createCompletion"];
}): ChatCompletionsTransport {
  return {
    createCompletion:
      opts?.createCompletion ??
      (vi.fn(async () => opts?.response ?? chatCompletionResponse()) as ChatCompletionsTransport["createCompletion"]),
    createCompletionStream:
      opts?.createCompletionStream ??
      (vi.fn(async () => opts?.stream ?? sseStream(STREAM_FRAMES)) as ChatCompletionsTransport["createCompletionStream"]),
  };
}

/**
 * Identity surface (mirrors the Chat Completions gateway surface): speaks the
 * canonical pivot natively, so all translators are identity. Used to exercise
 * the direct-model branch's stream / non-stream / capability-gating paths
 * without coupling the test to responses.ts's private surface closure.
 */
interface IdentityParsed {
  model?: string;
  stream?: boolean;
  tools?: unknown[];
  tool_choice?: unknown;
  messages?: unknown;
}

const identitySurface: Surface<IdentityParsed> = {
  format: "openai",
  parse: (body) => body as IdentityParsed,
  translatorsFor: () => ({
    requestToCanonical: (parsed, upstreamModel) =>
      ({ ...parsed, model: upstreamModel }) as ChatCompletionRequest,
    responseFromCanonical: (response) => response,
    streamFromCanonical: (upstream) => sseStreamFromReadable(upstream),
  }),
};

/** Yields raw string frames from a ReadableStream<Uint8Array>. */
async function* sseStreamFromReadable(
  upstream: ReadableStream<Uint8Array>,
): AsyncIterable<string> {
  const decoder = new TextDecoder();
  for await (const chunk of upstream as unknown as AsyncIterable<Uint8Array>) {
    yield decoder.decode(chunk, { stream: true });
  }
  yield decoder.decode();
}

// ---------------------------------------------------------------------------
// App harness: one route delegating to pipeline.handle
// ---------------------------------------------------------------------------

interface AppHarness {
  app: FastifyInstance;
  getClient: (m: GatewayModelConfig) => ChatCompletionsTransport;
}

function buildApp(opts: {
  config?: AppConfig;
  getClient?: (m: GatewayModelConfig) => ChatCompletionsTransport;
  surface?: Surface<IdentityParsed>;
  unknownFieldCounters?: Map<string, UnknownFieldCounters>;
}): AppHarness {
  const getClient = opts.getClient ?? (() => fakeTransport());

  const app = Fastify({ logger: false });
  const pipeline = createRequestPipeline({
    config: opts.config ?? config,
    log: app.log,
    getClient: (m) => getClient(m),
    unknownFieldCounters: opts.unknownFieldCounters ?? new Map(),
  });
  app.post("/", async (request: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => {
    return pipeline.handle(opts.surface ?? identitySurface, request, reply);
  });

  return { app, getClient };
}

// ---------------------------------------------------------------------------
// Direct-model branch
// ---------------------------------------------------------------------------

describe("request pipeline — direct-model branch", () => {
  it("proxies a non-stream request and returns the canonical response (identity surface)", async () => {
    const createCompletion = vi.fn(async () => chatCompletionResponse());
    const { app } = buildApp({
      getClient: () => fakeTransport({ createCompletion }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        object: "chat.completion",
        model: "glm-5.1-upstream",
      });
      // The pipeline stamps the upstream model name onto the request.
      expect(createCompletion).toHaveBeenCalledTimes(1);
      const [sentRequest] = createCompletion.mock.calls[0]!;
      expect(sentRequest).toMatchObject({ model: "glm-5.1-upstream" });
    } finally {
      await app.close();
    }
  });

  it("streams an SSE response and frames the upstream stream (identity surface)", async () => {
    const createCompletionStream = vi.fn(async () => sseStream(STREAM_FRAMES));
    const { app } = buildApp({
      getClient: () => fakeTransport({ createCompletionStream }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/event-stream");
      expect(response.headers["cache-control"]).toBe("no-cache, no-transform");
      expect(response.body).toContain("chat.completion.chunk");
      expect(response.body).toContain("data: [DONE]");
      expect(createCompletionStream).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("returns 404 when the requested model is not configured", async () => {
    const { app } = buildApp({ getClient: () => fakeTransport() });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "unknown-model", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({
        error: { message: expect.stringContaining("not configured") },
      });
    } finally {
      await app.close();
    }
  });

  it("rejects streaming with 400 when the model does not support streaming", async () => {
    const noStreamModel: GatewayModelConfig = { ...model, supportsStreaming: false };
    const { app } = buildApp({
      config: { ...config, models: [noStreamModel] },
      getClient: () => fakeTransport(),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: { message: expect.stringContaining("does not support streaming") },
      });
    } finally {
      await app.close();
    }
  });

  it("rejects tool use with 400 when the model does not support tools", async () => {
    const noToolsModel: GatewayModelConfig = { ...model, supportsTools: false };
    const { app } = buildApp({
      config: { ...config, models: [noToolsModel] },
      getClient: () => fakeTransport(),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: {
          model: "glm-5.1",
          messages: [{ role: "user", content: "hi" }],
          tools: [{ type: "function", function: { name: "search" } }],
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: { message: expect.stringContaining("does not support tools") },
      });
    } finally {
      await app.close();
    }
  });

  it("threads ctx.config.maxRetries into the direct-model non-stream PerRequestOptions", async () => {
    const createCompletion = vi.fn(async () => chatCompletionResponse());
    const { app } = buildApp({
      config: { ...config, maxRetries: 2 },
      getClient: () => fakeTransport({ createCompletion }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(createCompletion).toHaveBeenCalledTimes(1);
      const [, , options] = createCompletion.mock.calls[0]!;
      expect(options).toMatchObject({ maxRetries: 2, timeoutMs: 30_000 });
    } finally {
      await app.close();
    }
  });

  it("threads ctx.config.maxRetries into the direct-model stream PerRequestOptions", async () => {
    const createCompletionStream = vi.fn(async () => sseStream(STREAM_FRAMES));
    const { app } = buildApp({
      config: { ...config, maxRetries: 3 },
      getClient: () => fakeTransport({ createCompletionStream }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(createCompletionStream).toHaveBeenCalledTimes(1);
      const [, , options] = createCompletionStream.mock.calls[0]!;
      expect(options).toMatchObject({ maxRetries: 3, timeoutMs: 30_000 });
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Surface-specific hooks
// ---------------------------------------------------------------------------

describe("request pipeline — surface hooks", () => {
  it("invokes handleUnknownFields on the direct-model branch when present", async () => {
    const handleUnknownFields = vi.fn();
    const surface: Surface<IdentityParsed> = {
      ...identitySurface,
      handleUnknownFields,
    };
    const counters = new Map<string, UnknownFieldCounters>();
    const { app } = buildApp({ surface, unknownFieldCounters: counters });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(handleUnknownFields).toHaveBeenCalledTimes(1);
      // Hook receives the model config, the raw body, the counters map, and the request id.
      const [hookModel, hookBody] = handleUnknownFields.mock.calls[0]!;
      expect(hookModel).toMatchObject({ name: "glm-5.1" });
      expect(hookBody).toMatchObject({ model: "glm-5.1" });
    } finally {
      await app.close();
    }
  });

  it("falls back via onStream406 when the upstream rejects streaming with HTTP 406", async () => {
    const createCompletionStream = vi.fn(async () => {
      throw new UpstreamHttpError(406, "Not Acceptable", "streaming not supported");
    });
    const createCompletion = vi.fn(async () => chatCompletionResponse());

    // A translating surface that synthesizes a stream from the non-stream
    // response (mirrors the Anthropic 406 fallback). The onStream406 hook
    // rewrites the response into a single SSE frame.
    const onStream406 = vi.fn(async ({ client, upstreamRequest, reply }) => {
      const upstreamResponse = await client.createCompletion(upstreamRequest, "req", {
        timeoutMs: 30_000,
      });
      setSseStyleHeaders(reply);
      return reply.send(
        Readable.from(
          (async function* () {
            yield `event: message_start\ndata: ${JSON.stringify({ upstream: upstreamResponse.id })}\n\n`;
            yield "data: [DONE]\n\n";
          })(),
        ),
      );
    });

    const surface: Surface<IdentityParsed> = {
      ...identitySurface,
      format: "anthropic",
      onStream406,
    };

    const { app } = buildApp({
      surface,
      getClient: () => fakeTransport({ createCompletionStream, createCompletion }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(createCompletionStream).toHaveBeenCalledTimes(1);
      expect(onStream406).toHaveBeenCalledTimes(1);
      // The fallback retried non-stream and synthesized a stream.
      expect(createCompletion).toHaveBeenCalledTimes(1);
      expect(response.headers["content-type"]).toContain("text/event-stream");
      expect(response.body).toContain("message_start");
      expect(response.body).toContain("data: [DONE]");
    } finally {
      await app.close();
    }
  });

  it("does not invoke onStream406 when the upstream error is not a 406", async () => {
    const createCompletionStream = vi.fn(async () => {
      throw new UpstreamHttpError(500, "Internal Server Error", "boom");
    });
    const onStream406 = vi.fn();
    const surface: Surface<IdentityParsed> = {
      ...identitySurface,
      format: "anthropic",
      onStream406,
    };
    const { app } = buildApp({
      surface,
      getClient: () => fakeTransport({ createCompletionStream }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });

      // A 500 is surfaced verbatim via the surface's error format, not the
      // 406 fallback.
      expect(response.statusCode).toBe(500);
      expect(onStream406).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

// Minimal SSE header setter used by the 406-fallback test surface.
function setSseStyleHeaders(reply: FastifyReply): void {
  reply
    .code(200)
    .header("content-type", "text/event-stream")
    .header("cache-control", "no-cache, no-transform")
    .header("connection", "keep-alive")
    .header("x-accel-buffering", "no");
}

