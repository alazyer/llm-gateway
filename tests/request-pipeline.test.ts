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
import { InMemoryWorkspaceStorage } from "../src/workspace/storage.js";
import { extractUsageFromBody } from "../src/workspace/usage.js";
import type { Workspace } from "../src/workspace/entity.js";
import { translateStream } from "../src/routes/stream-helpers.js";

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

// ---------------------------------------------------------------------------
// §max_input_tokens budget gate
// ---------------------------------------------------------------------------

/**
 * A surface that exposes a configurable `estimateInputTokens` hook, so the
 * gate can be driven independently of the real translators. Mirrors the
 * `identitySurface` shape but lets a test force the estimate (or omit the hook
 * to exercise the opt-out path). The `format` is settable so the 400 body is
 * produced by a real per-surface error builder.
 */
function surfaceWithEstimator(opts: {
  format?: Surface<IdentityParsed>["format"];
  estimateInputTokens?: (parsed: IdentityParsed) => number | undefined;
}): Surface<IdentityParsed> {
  return {
    ...identitySurface,
    ...(opts.format !== undefined ? { format: opts.format } : {}),
    ...(opts.estimateInputTokens !== undefined
      ? { estimateInputTokens: opts.estimateInputTokens }
      : {}),
  };
}

/** The three surfaces the gate must cover, each producing a distinct error body. */
const GATE_SURFACE_FORMATS = ["openai", "anthropic", "gateway"] as const;

describe("request pipeline — §max_input_tokens budget gate", () => {
  it("rejects with 400 when the estimate exceeds max_input_tokens and makes NO upstream call (each surface format)", async () => {
    for (const format of GATE_SURFACE_FORMATS) {
      const getClient = vi.fn(() => fakeTransport());
      const { app } = buildApp({
        config: { ...config, models: [{ ...model, maxInputTokens: 5 }] },
        getClient,
        surface: surfaceWithEstimator({
          format,
          estimateInputTokens: () => 1000,
        }),
      });

      try {
        const response = await app.inject({
          method: "POST",
          url: "/",
          payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
        });

        expect(response.statusCode).toBe(400);
        // The message names the model and the budget for operator clarity.
        const body = response.json();
        expect(JSON.stringify(body)).toContain("max input tokens");
        expect(JSON.stringify(body)).toContain("glm-5.1");
        // The load-bearing assertion: a budget-exceeded request MUST NOT reach
        // the upstream client (no wasted round-trip). The fake transport's
        // `createCompletion` throws on any non-stubbed URL in the e2e stub; here
        // it is never constructed at all.
        expect(getClient).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    }
  });

  it("does not enforce when the estimate is under the budget (200, upstream called once)", async () => {
    const createCompletion = vi.fn(async () => chatCompletionResponse());
    const { app } = buildApp({
      config: { ...config, models: [{ ...model, maxInputTokens: 100_000 }] },
      getClient: () => fakeTransport({ createCompletion }),
      surface: surfaceWithEstimator({ estimateInputTokens: () => 5 }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(createCompletion).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("does not enforce when max_input_tokens is null (200, upstream called once)", async () => {
    const createCompletion = vi.fn(async () => chatCompletionResponse());
    const { app } = buildApp({
      // `maxInputTokens: null` is the default for any model without the field.
      config: { ...config, models: [{ ...model, maxInputTokens: null }] },
      getClient: () => fakeTransport({ createCompletion }),
      surface: surfaceWithEstimator({ estimateInputTokens: () => 1000 }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(createCompletion).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("does not enforce when the surface omits estimateInputTokens (opt-out, 200, upstream called once)", async () => {
    const createCompletion = vi.fn(async () => chatCompletionResponse());
    const { app } = buildApp({
      config: { ...config, models: [{ ...model, maxInputTokens: 5 }] },
      getClient: () => fakeTransport({ createCompletion }),
      // `identitySurface` has no `estimateInputTokens` hook — a surface that
      // cannot estimate opts out cleanly via the `?.` + `undefined` check.
      surface: identitySurface,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(createCompletion).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Workspace usage tracking tests
// ---------------------------------------------------------------------------

/** A response with usage data. */
function chatCompletionResponseWithUsage(): ChatCompletionResponse {
  return {
    id: "chatcmpl-usage",
    object: "chat.completion",
    created: 1_718_000_000,
    model: "glm-5.1-upstream",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "Hello" },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
  };
}

/** SSE frames with a final usage chunk. */
const STREAM_FRAMES_WITH_USAGE = [
  'data: {"id":"chatcmpl-u","object":"chat.completion.chunk","created":1718000000,"model":"glm-5.1-upstream","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n',
  'data: {"id":"chatcmpl-u","object":"chat.completion.chunk","created":1718000000,"model":"glm-5.1-upstream","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":60,"total_tokens":110}}\n\n',
  "data: [DONE]\n\n",
];

/** SSE frames with no usage chunk. */
const STREAM_FRAMES_NO_USAGE = [
  'data: {"id":"chatcmpl-nu","object":"chat.completion.chunk","created":1718000000,"model":"glm-5.1-upstream","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n',
  'data: {"id":"chatcmpl-nu","object":"chat.completion.chunk","created":1718000000,"model":"glm-5.1-upstream","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  "data: [DONE]\n\n",
];

/** Surface with extractUsage (mirrors all three real surfaces). Uses translateStream
 * so the translator side-channel can capture usage from the final SSE chunk. */
const usageSurface: Surface<IdentityParsed> = {
  format: "openai",
  parse: (body) => body as IdentityParsed,
  translatorsFor: () => ({
    requestToCanonical: (parsed, upstreamModel) =>
      ({ ...parsed, model: upstreamModel }) as ChatCompletionRequest,
    responseFromCanonical: (response) => response,
    streamFromCanonical: (upstream, opts, onUsage) =>
      translateStream(upstream, opts ?? {}, onUsage),
  }),
  extractUsage: (response) =>
    extractUsageFromBody(response as Record<string, unknown>),
};

async function createTestWorkspace(): Promise<{ storage: InMemoryWorkspaceStorage; workspace: Workspace }> {
  const storage = new InMemoryWorkspaceStorage();
  const workspace = await storage.createWorkspace({
    name: "test",
    displayName: "Test",
    ownerId: "owner",
  });
  return { storage, workspace };
}

function buildAppWithUsage(opts: {
  storage: InMemoryWorkspaceStorage;
  workspace: Workspace;
  getClient?: (m: GatewayModelConfig) => ChatCompletionsTransport;
  surface?: Surface<IdentityParsed>;
}): { app: FastifyInstance; storage: InMemoryWorkspaceStorage } {
  const getClient = opts.getClient ?? (() => fakeTransport());
  const app = Fastify({ logger: false });
  const pipeline = createRequestPipeline({
    config,
    log: app.log,
    getClient: (m) => getClient(m),
    unknownFieldCounters: new Map(),
    storage: opts.storage,
  });
  app.post("/", async (request: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => {
    request.workspace = opts.workspace;
    return pipeline.handle(opts.surface ?? usageSurface, request, reply);
  });
  return { app, storage: opts.storage };
}

describe("request pipeline — workspace usage tracking", () => {
  it("records non-streaming usage with real token counts", async () => {
    const { storage, workspace } = await createTestWorkspace();
    const { app } = buildAppWithUsage({
      storage,
      workspace,
      getClient: () => fakeTransport({ response: chatCompletionResponseWithUsage() }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      const summary = await storage.getUsageSummary(
        workspace.id,
        "2000-01-01T00:00:00.000Z",
        "2999-12-31T23:59:59.999Z",
      );
      expect(summary.totalRequests).toBe(1);
      expect(summary.totalPromptTokens).toBe(100);
      expect(summary.totalCompletionTokens).toBe(200);
      expect(summary.totalTokens).toBe(300);
    } finally {
      await app.close();
    }
  });

  it("records zeros when upstream response has no usage object", async () => {
    const { storage, workspace } = await createTestWorkspace();
    const responseNoUsage: ChatCompletionResponse = {
      ...chatCompletionResponseWithUsage(),
      usage: undefined,
    };
    const { app } = buildAppWithUsage({
      storage,
      workspace,
      getClient: () => fakeTransport({ response: responseNoUsage }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      const summary = await storage.getUsageSummary(
        workspace.id,
        "2000-01-01T00:00:00.000Z",
        "2999-12-31T23:59:59.999Z",
      );
      expect(summary.totalRequests).toBe(1);
      expect(summary.totalPromptTokens).toBe(0);
      expect(summary.totalCompletionTokens).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("records streaming usage via translator side-channel", async () => {
    const { storage, workspace } = await createTestWorkspace();
    const { app } = buildAppWithUsage({
      storage,
      workspace,
      getClient: () => fakeTransport({ stream: sseStream(STREAM_FRAMES_WITH_USAGE) }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      const summary = await storage.getUsageSummary(
        workspace.id,
        "2000-01-01T00:00:00.000Z",
        "2999-12-31T23:59:59.999Z",
      );
      expect(summary.totalRequests).toBe(1);
      expect(summary.totalPromptTokens).toBe(50);
      expect(summary.totalCompletionTokens).toBe(60);
      expect(summary.totalTokens).toBe(110);
    } finally {
      await app.close();
    }
  });

  it("records zeros when streaming has no usage chunk (finally fallback)", async () => {
    const { storage, workspace } = await createTestWorkspace();
    const { app } = buildAppWithUsage({
      storage,
      workspace,
      getClient: () => fakeTransport({ stream: sseStream(STREAM_FRAMES_NO_USAGE) }),
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      const summary = await storage.getUsageSummary(
        workspace.id,
        "2000-01-01T00:00:00.000Z",
        "2999-12-31T23:59:59.999Z",
      );
      expect(summary.totalRequests).toBe(1);
      expect(summary.totalPromptTokens).toBe(0);
      expect(summary.totalCompletionTokens).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("does not double-record: onResponse hook skips when pipeline recorded", async () => {
    const { storage, workspace } = await createTestWorkspace();
    const { app } = buildAppWithUsage({
      storage,
      workspace,
      getClient: () => fakeTransport({ response: chatCompletionResponseWithUsage() }),
    });

    // Register the onResponse hook (same as registerUsageTracking)
    registerUsageTrackingHook(app, storage);

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      const summary = await storage.getUsageSummary(
        workspace.id,
        "2000-01-01T00:00:00.000Z",
        "2999-12-31T23:59:59.999Z",
      );
      // Only 1 record (pipeline recorded real usage, hook skipped via dedup).
      expect(summary.totalRequests).toBe(1);
      expect(summary.totalPromptTokens).toBe(100);
    } finally {
      await app.close();
    }
  });

  it("still returns 200 when storage.recordUsage throws", async () => {
    const { storage, workspace } = await createTestWorkspace();
    const recordUsageSpy = vi.spyOn(storage, "recordUsage").mockRejectedValue(new Error("DB down"));
    const { app } = buildAppWithUsage({
      storage,
      workspace,
      getClient: () => fakeTransport({ response: chatCompletionResponseWithUsage() }),
    });
    const warnSpy = vi.spyOn(app.log, "warn");

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(recordUsageSpy).toHaveBeenCalled();
      expect(
        warnSpy.mock.calls.some(
          (call) => typeof call[1] === "string" && call[1].includes("Usage recording failed."),
        ),
      ).toBe(true);
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Improvement 3 — cross-family pivot-fallback override site remains reachable
// for a future fourth surface (D3). After the two production `resolveClientSurface`
// instance hooks were removed (responses/anthropic surfaces), the override site
// at `request-pipeline.ts:884-906` (`log.warn` + `x-pivot-fallback: true`) goes
// quiet for every current `upstreamSurface` value — but the interface hook
// `Surface.resolveClientSurface?` stays, so a future fourth surface (or a
// test stub with a non-identity hook) still trips it. This proves the
// safety net is live and was not ripped out wholesale.
// ---------------------------------------------------------------------------

describe("cross-family pivot-fallback override site — reachable for a future fourth surface (D3)", () => {
  it("fires the pivot-fallback warn + x-pivot-fallback header when a Surface's resolveClientSurface rewrites the upstream surface", async () => {
    // A model declaring a `responses` upstream surface...
    const responsesModel: GatewayModelConfig = { ...model, upstreamSurface: "responses" };
    const responsesConfig: AppConfig = { ...config, models: [responsesModel] };

    // ...paired with a test-only Surface whose `resolveClientSurface` rewrites
    // `responses` → `chat-completions` (mimicking a future fourth-surface
    // fallback). The production surfaces no longer carry this hook; the stub
    // proves the override site is still reachable through the interface seam.
    const stubSurface: Surface<IdentityParsed> = {
      ...identitySurface,
      resolveClientSurface: (upstreamSurface) =>
        upstreamSurface === "responses" ? "chat-completions" : upstreamSurface,
    };

    const createCompletion = vi.fn(async () => chatCompletionResponse());
    const { app } = buildApp({
      config: responsesConfig,
      getClient: () => fakeTransport({ createCompletion }),
      surface: stubSurface,
    });
    const warnSpy = vi.spyOn(app.log, "warn");

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      // §9.2: the pivot-fallback header IS set — the override site fired.
      expect(response.headers["x-pivot-fallback"]).toBe("true");
      // §9.1: the warn log IS emitted, carrying the declared vs resolved surface.
      const pivotWarn = warnSpy.mock.calls.find(
        (call) => typeof call[1] === "string" && call[1].includes("Cross-family pivot fallback"),
      );
      expect(pivotWarn).toBeDefined();
      expect(pivotWarn?.[0]).toMatchObject({
        declaredUpstreamSurface: "responses",
        resolvedSurface: "chat-completions",
      });
    } finally {
      await app.close();
    }
  });

  it("does NOT fire the pivot-fallback when no resolveClientSurface hook is present (the production default)", async () => {
    // The identity surface has NO `resolveClientSurface` hook — mirroring the
    // production surfaces after the two instance hooks were removed. The
    // override site's optional chaining (`surface.resolveClientSurface?.(...)`)
    // falls back to the declared surface, so `clientSurface === upstreamSurface`
    // and no fallback fires.
    const responsesModel: GatewayModelConfig = { ...model, upstreamSurface: "responses" };
    const responsesConfig: AppConfig = { ...config, models: [responsesModel] };

    const createCompletion = vi.fn(async () => chatCompletionResponse());
    const { app } = buildApp({
      config: responsesConfig,
      getClient: () => fakeTransport({ createCompletion }),
      surface: identitySurface,
    });
    const warnSpy = vi.spyOn(app.log, "warn");

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
      const pivotWarn = warnSpy.mock.calls.find(
        (call) => typeof call[1] === "string" && call[1].includes("Cross-family pivot fallback"),
      );
      expect(pivotWarn).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

/** Helper: register the onResponse usage tracking hook on a Fastify app. */
function registerUsageTrackingHook(app: FastifyInstance, storage: InMemoryWorkspaceStorage): void {
  app.addHook("onResponse", async (request: FastifyRequest) => {
    if (!request.workspace) return;
    if (request.usageRecorded) return;
    const path = request.url.split("?")[0] ?? "";
    const body = request.body as Record<string, unknown> | undefined;
    const model = typeof body?.["model"] === "string" ? body["model"] : "unknown";
    await storage.recordUsage({
      workspaceId: request.workspace.id,
      model,
      route: path,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    });
  });
}

