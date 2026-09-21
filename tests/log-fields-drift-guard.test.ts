/**
 * Drift-guard test for the canonical request-lifecycle log fields
 * (Improvement 5 — standardize structured request/response log fields).
 *
 * The gateway's `gateway_*` metrics share one vocabulary (`surface`, `model`,
 * `stream`, `status_class`, `error_kind`/`outcome`). The log side now mirrors
 * it: every request-lifecycle log site carries the canonical
 * {@link RequestLogContext} field set (assembled by `buildRequestLogContext`),
 * and the old ad-hoc names (`requestedModel`, transport `model`) are gone.
 *
 * This test is a **drift guard**: if a future edit drops a canonical field or
 * reintroduces an old name, the assertion fails. It does NOT assert log
 * *messages* (those are the log-volume contract and must not change). Two
 * assertion styles:
 *
 * 1. **Field-presence on captured pino records (pipeline).** Drive one
 *    non-stream and one stream request through the direct-model pipeline
 *    branch with a real pino instance writing to a capturing destination.
 *    Assert each emitted record at the key sites carries the canonical fields
 *    and that the old names are absent.
 * 2. **Field-presence on the transport error mapper.** Drive a
 *    `ChatCompletionsClient` with a failing mock fetch and a capturing mock
 *    logger; assert the mapped-error warn record carries `requestId`/
 *    `surface`/`publicModel`/`statusClass`/`outcome` and that `model` (old
 *    name) is absent.
 */
import { Writable } from "node:stream";

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig, GatewayModelConfig } from "../src/config.js";
import {
  buildRequestLogContext,
  createRequestPipeline,
  type Surface,
  type UnknownFieldCounters,
} from "../src/routes/request-pipeline.js";
import { surfaceFromUrl } from "../src/shared.js";
import {
  ChatCompletionsClient,
  UpstreamHttpError,
} from "../src/upstream/chat-completions-client.js";
import type { ChatCompletionRequest, ChatCompletionResponse } from "../src/contracts.js";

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

const STREAM_FRAMES = [
  'data: {"id":"chatcmpl-s","object":"chat.completion.chunk","created":1718000000,"model":"glm-5.1-upstream","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n',
  "data: [DONE]\n\n",
];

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

/** A fake transport returning canned non-stream / stream responses. */
function fakeTransport(opts?: {
  createCompletion?: () => Promise<ChatCompletionResponse>;
  createCompletionStream?: () => Promise<ReadableStream<Uint8Array>>;
}): {
  createCompletion: () => Promise<ChatCompletionResponse>;
  createCompletionStream: () => Promise<ReadableStream<Uint8Array>>;
} {
  return {
    createCompletion: opts?.createCompletion ?? (vi.fn(async () => chatCompletionResponse())),
    createCompletionStream: opts?.createCompletionStream ?? (vi.fn(async () => sseStream(STREAM_FRAMES))),
  };
}

/** Identity surface: speaks the canonical pivot natively (identity translators). */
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
    streamFromCanonical: (upstream) => upstream,
  }),
};

// ---------------------------------------------------------------------------
// Capturing pino destination
// ---------------------------------------------------------------------------

/**
 * A writable that collects each newline-delimited JSON record pino emits, so
 * the test can assert on the canonical field set at each log site. Mirrors the
 * capturing-destination pattern the plan §5 prescribes: a real pino instance
 * (Fastify's logger) writing to a collecting stream.
 */
function createCapturingDestination(): { stream: Writable; records: Record<string, unknown>[] } {
  const records: Record<string, unknown>[] = [];
  let buffer = "";
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        const trimmed = line.trim();
        if (trimmed.length > 0) {
          try {
            records.push(JSON.parse(trimmed) as Record<string, unknown>);
          } catch {
            // skip non-JSON lines (e.g. pino non-JSON noise)
          }
        }
      }
      callback();
    },
  });
  return { stream, records };
}

/**
 * Build the pipeline app harness with a capturing pino logger (level "debug"
 * so the model-selected debug log is emitted). One route delegates to
 * `pipeline.handle`.
 */
function buildCapturingApp(opts: {
  transport: ReturnType<typeof fakeTransport>;
  url?: string;
}): { app: FastifyInstance; records: Record<string, unknown>[] } {
  const { stream, records } = createCapturingDestination();
  const app = Fastify({ logger: { level: "debug", stream } });
  const pipeline = createRequestPipeline({
    config,
    log: app.log,
    getClient: () => opts.transport as never,
    unknownFieldCounters: new Map() as UnknownFieldCounters,
  });
  const routeUrl = opts.url ?? "/v1/chat/completions";
  app.post(routeUrl, async (request: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => {
    return pipeline.handle(identitySurface, request, reply);
  });
  return { app, records };
}

/** Filter captured records by log message substring (one log site). */
function recordsWithMessage(records: Record<string, unknown>[], needle: string): Record<string, unknown>[] {
  return records.filter((r) => typeof r.msg === "string" && r.msg.includes(needle));
}

// ---------------------------------------------------------------------------
// Test 1: pipeline log-site canonical fields
// ---------------------------------------------------------------------------

describe("log-fields drift guard — pipeline log sites", () => {
  it("non-stream request emits canonical fields at entry, model-selected, and dispatch sites", async () => {
    const transport = fakeTransport();
    const { app, records } = buildCapturingApp({ transport });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });
      expect(response.statusCode).toBe(200);

      // Entry log site: `Handling ... request.`
      const entry = recordsWithMessage(records, "Handling openai request.")[0];
      expect(entry, "entry log emitted").toBeDefined();
      expect(entry).toMatchObject({
        requestId: expect.any(String),
        surface: surfaceFromUrl("/v1/chat/completions"),
        method: "POST",
        path: "/v1/chat/completions",
        stream: false,
        publicModel: "glm-5.1",
      });
      // The old name `requestedModel` is gone (the rename held).
      expect(entry).not.toHaveProperty("requestedModel");

      // Model-selected debug site: `Selected upstream target for ...`
      const selected = recordsWithMessage(records, "Selected upstream target for openai request.")[0];
      expect(selected, "model-selected log emitted").toBeDefined();
      expect(selected).toMatchObject({
        requestId: expect.any(String),
        surface: surfaceFromUrl("/v1/chat/completions"),
        publicModel: "glm-5.1",
        upstreamModel: "glm-5.1-upstream",
      });

      // Non-stream dispatch site: `Proxying non-stream ... request upstream.`
      const dispatch = recordsWithMessage(records, "Proxying non-stream openai request upstream.")[0];
      expect(dispatch, "non-stream dispatch log emitted").toBeDefined();
      expect(dispatch).toMatchObject({
        requestId: expect.any(String),
        surface: surfaceFromUrl("/v1/chat/completions"),
        stream: false,
        publicModel: "glm-5.1",
        latencyMs: expect.any(Number),
      });
    } finally {
      await app.close();
    }
  });

  it("stream request emits canonical fields at the streaming-dispatch site (with latencyMs)", async () => {
    const transport = fakeTransport();
    const { app, records } = buildCapturingApp({ transport });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });
      expect(response.statusCode).toBe(200);

      // Streaming-dispatch site: `Proxying streaming ... request upstream.`
      const dispatch = recordsWithMessage(records, "Proxying streaming openai request upstream.")[0];
      expect(dispatch, "streaming dispatch log emitted").toBeDefined();
      expect(dispatch).toMatchObject({
        requestId: expect.any(String),
        surface: surfaceFromUrl("/v1/chat/completions"),
        stream: true,
        publicModel: "glm-5.1",
        latencyMs: expect.any(Number),
      });
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Test 2: transport error-mapper canonical fields
// ---------------------------------------------------------------------------

describe("log-fields drift guard — transport error mapper", () => {
  it("a mapped upstream error warn carries requestId/surface/publicModel/statusClass/outcome (and not `model`)", async () => {
    const warn = vi.fn();
    const client = new ChatCompletionsClient({
      baseUrl: "https://provider.example/v1",
      apiKey: "test-key",
      fetchFn: vi.fn(async () =>
        new Response(JSON.stringify({ error: { message: "upstream blew up" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      ) as unknown as typeof fetch,
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      maxRetries: 0,
    });

    await expect(
      client.createCompletion(
        { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
        "req-xyz",
      ),
    ).rejects.toThrow(UpstreamHttpError);

    expect(warn).toHaveBeenCalled();
    // The APIError branch warns with the upstream surface + statusText.
    const [context] = warn.mock.calls.find((call) =>
      typeof (call[1] as string) === "string" &&
      (call[1] as string).includes("returned a non-success response"),
    ) ?? [undefined];
    expect(context).toBeDefined();
    expect(context).toMatchObject({
      requestId: "req-xyz",
      surface: "/v1/chat/completions",
      publicModel: "glm-5.1",
      statusClass: "5xx",
      outcome: "upstream_error",
    });
    // The old name `model` is gone (the rename held).
    expect(context).not.toHaveProperty("model");
  });
});

// ---------------------------------------------------------------------------
// Test 3: the helper itself strips undefined keys
// ---------------------------------------------------------------------------

describe("buildRequestLogContext", () => {
  it("omits undefined fields so absence stays meaningful", () => {
    const ctx = buildRequestLogContext({
      requestId: "req-1",
      surface: "/v1/chat/completions",
      method: "POST",
      path: "/v1/chat/completions",
      stream: false,
      publicModel: "glm-5.1",
      upstreamModel: undefined,
      latencyMs: undefined,
    });
    expect(ctx).toMatchObject({
      requestId: "req-1",
      surface: "/v1/chat/completions",
      method: "POST",
      path: "/v1/chat/completions",
      stream: false,
      publicModel: "glm-5.1",
    });
    expect(ctx).not.toHaveProperty("upstreamModel");
    expect(ctx).not.toHaveProperty("latencyMs");
  });
});
