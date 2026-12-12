/**
 * Exactly-once workspace-usage coverage for the request pipeline.
 *
 * `src/routes/request-pipeline.ts` records workspace usage across three call
 * sites (copilot-proxy ~709, chain ~774, direct-model ~933) and three recording
 * paths: non-streaming (`recordUsageFromPipeline` via `surface.extractUsage`),
 * streaming (`createStreamingUsageRecorder` on the `onUsage` side-channel), and
 * a zero-token fallback (`recordStreamingUsageFallback`, fired by a
 * `wrapWithFinally` when the stream's `onUsage` never fired).
 *
 * The invariant under test: **usage is recorded exactly once per request**,
 * across all three surfaces (Responses / Anthropic / Chat Completions — exercised
 * here through the three translator side-channels the real surfaces use) and
 * both modes (stream / non-stream), with a zero-token entry when usage data is
 * absent and no recording attempted when there is no workspace / no storage.
 *
 * The harness mirrors `tests/request-pipeline.test.ts` (a Fastify app with one
 * route delegating to `pipeline.handle`, an identity/translator surface, and a
 * fake `ChatCompletionsTransport`). The exactly-once assertion is made explicit
 * by spying on `WorkspaceStorage.recordUsage` and asserting the call count.
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";

import type { CopilotProxyModel, CopilotProxyStreamMessage } from "@llm-gateway/shared";
import type { AppConfig, GatewayModelConfig } from "../src/config.js";
import type { ChatCompletionRequest, ChatCompletionResponse } from "../src/contracts.js";
import type { CopilotProxyConnectionRegistry } from "../src/copilot-proxy/registry.js";
import { createRequestPipeline, type Surface, type UnknownFieldCounters } from "../src/routes/request-pipeline.js";
import { createAnthropicMessageStreamTranslator } from "../src/translation/anthropic/stream.js";
import { createChatCompletionStreamTranslator } from "../src/translation/stream.js";
import type { ChatCompletionsTransport } from "../src/upstream/chat-completions-client.js";
import { InMemoryWorkspaceStorage } from "../src/workspace/storage.js";
import { extractUsageFromBody } from "../src/workspace/usage.js";
import type { Workspace } from "../src/workspace/entity.js";
import { translateAnthropicStream, translateStream } from "../src/routes/stream-helpers.js";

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

/** A canned non-stream response carrying real token counts. */
function responseWithUsage(prompt = 100, completion = 200, total = 300): ChatCompletionResponse {
  return {
    id: "chatcmpl-usage",
    object: "chat.completion",
    created: 1_718_000_000,
    model: "glm-5.1-upstream",
    choices: [
      { index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total },
  };
}

/** A canned non-stream response with no usage object at all. */
function responseWithoutUsage(): ChatCompletionResponse {
  return { ...responseWithUsage(), usage: undefined };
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

const textChunk = (content: string): string =>
  `data: {"id":"chatcmpl-u","object":"chat.completion.chunk","created":1718000000,"model":"glm-5.1-upstream","choices":[{"index":0,"delta":{"role":"assistant","content":"${content}"},"finish_reason":null}]}\n\n`;

const stopChunkWithUsage = (prompt: number, completion: number, total: number): string =>
  `data: {"id":"chatcmpl-u","object":"chat.completion.chunk","created":1718000000,"model":"glm-5.1-upstream","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":${prompt},"completion_tokens":${completion},"total_tokens":${total}}}\n\n`;

const stopChunkNoUsage =
  'data: {"id":"chatcmpl-u","object":"chat.completion.chunk","created":1718000000,"model":"glm-5.1-upstream","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';

const DONE = "data: [DONE]\n\n";

/** SSE frames carrying a final usage chunk — exercises the `onUsage` path. */
const STREAM_WITH_USAGE = [textChunk("Hi"), stopChunkWithUsage(50, 60, 110), DONE];

/** SSE frames with no usage chunk — exercises the zero-token fallback path. */
const STREAM_NO_USAGE = [textChunk("Hi"), stopChunkNoUsage, DONE];

/** A fake transport returning canned non-stream / stream responses. */
function fakeTransport(opts?: {
  response?: ChatCompletionResponse;
  stream?: ReadableStream<Uint8Array>;
}): ChatCompletionsTransport {
  return {
    createCompletion: vi.fn(async () => opts?.response ?? responseWithUsage()) as ChatCompletionsTransport["createCompletion"],
    createCompletionStream: vi.fn(async () => opts?.stream ?? sseStream(STREAM_WITH_USAGE)) as ChatCompletionsTransport["createCompletionStream"],
  };
}

// ---------------------------------------------------------------------------
// Copilot-proxy raw CC streaming branch fixtures
// ---------------------------------------------------------------------------
//
// The `openaiSurface` above routes through `surface.translatorsFor(...)`'s
// `streamFromCanonical` (the `openaiSurface`-local `observePassthroughUsage`
// side-channel) on the *direct-model* path — it never reaches the copilot-proxy
// raw CC branch in `request-pipeline.ts` (the `!surface.copilotStreamTranslator`
// branch around line 728), which is exactly why the `rawRecorded` double-record
// bug went uncaught by the tests above. The fixtures below exercise that branch
// directly: a fake `CopilotProxyConnectionRegistry` that resolves a registered
// copilot model and dispatches a handle whose `events` emit a canned stream of
// `CopilotProxyStreamMessage`s. The pipeline's
// `createCopilotChatCompletionStream` synthesizes raw `chat.completion.chunk`
// frames from those messages; `observeRawStreamUsage` parses them and fires
// `onUsage` when a `stream_done` chunk carries `usage`.

const COPILOT_MODEL_ID = "copilot-glm";

const copilotModel: CopilotProxyModel = {
  id: COPILOT_MODEL_ID,
  name: "GLM Copilot",
  native_id: "copilot-glm-native",
  source: "copilot-",
  capabilities: {
    supports_streaming: true,
    supports_tools: true,
    supports_usage: true,
    supports_progress: false,
  },
};

/**
 * A minimal fake `CopilotProxyConnectionRegistry` exposing only the two methods
 * the pipeline touches on the raw CC streaming branch (`findModel` and
 * `dispatchRequest`). `findModel` returns the single registered copilot model;
 * `dispatchRequest` returns a handle whose `events` async-iterates the supplied
 * stream messages. The pipeline reads `copilotModel.id` (the public id) as the
 * recorded `model` value.
 */
function fakeCopilotRegistry(events: CopilotProxyStreamMessage[]): CopilotProxyConnectionRegistry {
  const registry = {
    findModel: (modelId: string) =>
      modelId === copilotModel.id
        ? { ...copilotModel, connectionId: "conn-1", created: 1_718_000_000 }
        : undefined,
    dispatchRequest: () => ({
      connectionId: "conn-1",
      events: (async function* () {
        for (const message of events) {
          yield message;
        }
      })(),
      cancel: () => {},
    }),
  } as unknown as CopilotProxyConnectionRegistry;
  return registry;
}

/** A copilot stream that emits a text delta then a `stream_done` carrying usage. */
const COPILOT_STREAM_WITH_USAGE: CopilotProxyStreamMessage[] = [
  { type: "stream_delta", id: "req-1", content_type: "text", content: "Hi" },
  {
    type: "stream_done",
    id: "req-1",
    usage: { input_tokens: 70, output_tokens: 80, total_tokens: 150 },
  },
];

/** A copilot stream that emits a text delta then a `stream_done` with no usage. */
const COPILOT_STREAM_NO_USAGE: CopilotProxyStreamMessage[] = [
  { type: "stream_delta", id: "req-1", content_type: "text", content: "Hi" },
  { type: "stream_done", id: "req-1" },
];

// ---------------------------------------------------------------------------
// Surfaces — one per real surface's stream side-channel
// ---------------------------------------------------------------------------

interface Parsed {
  model?: string;
  stream?: boolean;
  messages?: unknown;
  tools?: unknown[];
  tool_choice?: unknown;
}

/**
 * Identity surface mirroring the real Chat Completions surface's CC-diagonal:
 * the stream is forwarded raw and usage is observed inline (passthrough
 * observation, the same shape as `observePassthroughUsage`). `extractUsage`
 * reads `usage` off the raw CC response.
 */
const openaiSurface: Surface<Parsed> = {
  format: "openai",
  parse: (body) => body as Parsed,
  translatorsFor: () => ({
    requestToCanonical: (parsed, upstreamModel) =>
      ({ ...parsed, model: upstreamModel }) as ChatCompletionRequest,
    responseFromCanonical: (response) => response,
    streamFromCanonical: (upstream, _opts, onUsage) =>
      observePassthroughUsage(upstream, onUsage),
  }),
  extractUsage: (response) =>
    extractUsageFromBody(response as Record<string, unknown>),
};

/** Yield raw upstream bytes, firing `onUsage` for any chunk carrying `usage`. */
async function* observePassthroughUsage(
  upstream: ReadableStream<Uint8Array>,
  onUsage?: (usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) => void,
): AsyncGenerator<Uint8Array> {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (onUsage) {
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.startsWith("data:") && !line.includes("[DONE]")) {
            const data = line.slice(5).trim();
            if (data.length > 0) {
              try {
                const parsed = JSON.parse(data) as Record<string, unknown>;
                const usage = extractUsageFromBody(parsed);
                if (usage) {
                  onUsage({
                    prompt_tokens: usage.promptTokens,
                    completion_tokens: usage.completionTokens,
                    total_tokens: usage.totalTokens,
                  });
                }
              } catch {
                // skip unparseable lines
              }
            }
          }
        }
      }
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Responses-shaped surface mirroring `responsesSurface`: the stream runs through
 * `translateStream` (CC → Responses via `createChatCompletionStreamTranslator`),
 * whose `getUsage()` side-channel fires `onUsage` when the final CC chunk carries
 * `usage`. `extractUsage` reads usage off the raw CC response, exactly like the
 * real surface.
 */
const responsesSurface: Surface<Parsed> = {
  format: "gateway",
  parse: (body) => body as Parsed,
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

/**
 * Anthropic-shaped surface mirroring `anthropicSurface`: the stream runs through
 * `translateAnthropicStream` (CC → Anthropic via
 * `createAnthropicMessageStreamTranslator`), whose `getUsage()` side-channel
 * fires `onUsage` from the final CC chunk's `usage`. `extractUsage` reads usage
 * off the raw CC response.
 */
const anthropicSurface: Surface<Parsed> = {
  format: "anthropic",
  parse: (body) => body as Parsed,
  translatorsFor: () => ({
    requestToCanonical: (parsed, upstreamModel) =>
      ({ ...parsed, model: upstreamModel }) as ChatCompletionRequest,
    responseFromCanonical: (response) => response,
    streamFromCanonical: (upstream, opts, onUsage) =>
      translateAnthropicStream(upstream, opts ?? {}, onUsage),
  }),
  extractUsage: (response) =>
    extractUsageFromBody(response as Record<string, unknown>),
};

const SURFACES = [
  { name: "openai (chat-completions diagonal)", surface: openaiSurface },
  { name: "gateway (responses)", surface: responsesSurface },
  { name: "anthropic", surface: anthropicSurface },
] as const;

// ---------------------------------------------------------------------------
// App harness
// ---------------------------------------------------------------------------

async function createTestWorkspace(): Promise<{ storage: InMemoryWorkspaceStorage; workspace: Workspace }> {
  const storage = new InMemoryWorkspaceStorage();
  const workspace = await storage.createWorkspace({
    name: "test",
    displayName: "Test",
    ownerId: "owner",
  });
  return { storage, workspace };
}

interface UsageHarness {
  app: FastifyInstance;
  storage: InMemoryWorkspaceStorage;
  recordUsage: ReturnType<typeof vi.spyOn>;
}

function buildApp(opts: {
  storage?: InMemoryWorkspaceStorage;
  workspace?: Workspace;
  surface?: Surface<Parsed>;
  getClient?: (m: GatewayModelConfig) => ChatCompletionsTransport;
  copilotProxyRegistry?: CopilotProxyConnectionRegistry;
  allowedPrefixes?: readonly string[];
}): UsageHarness {
  const storage = opts.storage ?? new InMemoryWorkspaceStorage();
  const getClient = opts.getClient ?? (() => fakeTransport());
  const app = Fastify({ logger: false });
  const pipeline = createRequestPipeline({
    config,
    log: app.log,
    getClient: (m) => getClient(m),
    unknownFieldCounters: new Map() as Map<string, UnknownFieldCounters>,
    ...(opts.copilotProxyRegistry ? { copilotProxyRegistry: opts.copilotProxyRegistry } : {}),
    ...(opts.allowedPrefixes ? { allowedPrefixes: opts.allowedPrefixes } : {}),
    // Omit `storage` when there is no workspace so the pipeline's
    // `!ctx.storage || !request.workspace` guards short-circuit cleanly.
    ...(opts.workspace ? { storage } : {}),
  });
  app.post("/", async (request: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => {
    if (opts.workspace) {
      request.workspace = opts.workspace;
    }
    return pipeline.handle(opts.surface ?? openaiSurface, request, reply);
  });
  const recordUsage = vi.spyOn(storage, "recordUsage");
  return { app, storage, recordUsage };
}

// ---------------------------------------------------------------------------
// Non-streaming: extractUsage → recorded exactly once
// ---------------------------------------------------------------------------

describe("request pipeline usage — non-streaming", () => {
  it.each(SURFACES)("records real token counts exactly once via extractUsage ($name)", async ({ surface }) => {
    const { storage, workspace } = await createTestWorkspace();
    const { app, recordUsage } = buildApp({
      storage,
      workspace,
      surface,
      getClient: () => fakeTransport({ response: responseWithUsage(100, 200, 300) }),
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });
      expect(res.statusCode).toBe(200);
      // Exactly-once invariant.
      expect(recordUsage).toHaveBeenCalledTimes(1);
      const [record] = recordUsage.mock.calls[0]!;
      expect(record).toMatchObject({
        workspaceId: workspace.id,
        model: "glm-5.1",
        promptTokens: 100,
        completionTokens: 200,
        totalTokens: 300,
      });
    } finally {
      await app.close();
    }
  });

  it("records a zero-token entry exactly once when extractUsage returns undefined", async () => {
    const { storage, workspace } = await createTestWorkspace();
    const { app, recordUsage } = buildApp({
      storage,
      workspace,
      getClient: () => fakeTransport({ response: responseWithoutUsage() }),
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });
      expect(res.statusCode).toBe(200);
      expect(recordUsage).toHaveBeenCalledTimes(1);
      const [record] = recordUsage.mock.calls[0]!;
      // No usage object → pipeline falls back to zeros, still exactly once.
      expect(record).toMatchObject({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Streaming: onUsage fires → exactly once; fallback does not double-record
// ---------------------------------------------------------------------------

describe("request pipeline usage — streaming, onUsage fires", () => {
  it.each(SURFACES)("records real tokens exactly once and the fallback does not double-record ($name)", async ({ surface }) => {
    const { storage, workspace } = await createTestWorkspace();
    const { app, recordUsage } = buildApp({
      storage,
      workspace,
      surface,
      getClient: () => fakeTransport({ stream: sseStream(STREAM_WITH_USAGE) }),
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });
      expect(res.statusCode).toBe(200);
      // Exactly-once invariant: the onUsage side-channel recorded once; the
      // finally-fallback saw `recorded === true` and skipped.
      expect(recordUsage).toHaveBeenCalledTimes(1);
      const [record] = recordUsage.mock.calls[0]!;
      expect(record).toMatchObject({
        workspaceId: workspace.id,
        model: "glm-5.1",
        promptTokens: 50,
        completionTokens: 60,
        totalTokens: 110,
      });
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Streaming: onUsage never fires → zero-token fallback exactly once
// ---------------------------------------------------------------------------

describe("request pipeline usage — streaming, onUsage never fires", () => {
  it.each(SURFACES)("records a zero-token entry exactly once via the finally-fallback ($name)", async ({ surface }) => {
    const { storage, workspace } = await createTestWorkspace();
    const { app, recordUsage } = buildApp({
      storage,
      workspace,
      surface,
      getClient: () => fakeTransport({ stream: sseStream(STREAM_NO_USAGE) }),
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });
      expect(res.statusCode).toBe(200);
      // The stream produced no usage chunk, so onUsage never fired; the
      // finally-fallback recorded a single zero-token entry.
      expect(recordUsage).toHaveBeenCalledTimes(1);
      const [record] = recordUsage.mock.calls[0]!;
      expect(record).toMatchObject({
        workspaceId: workspace.id,
        model: "glm-5.1",
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      });
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// No workspace / no storage: no recording attempted, no throw
// ---------------------------------------------------------------------------

describe("request pipeline usage — no workspace / no storage", () => {
  it("does not record and does not throw when there is no workspace context", async () => {
    // No workspace attached to the request → every recording guard short-circuits.
    const { app, storage, recordUsage } = buildApp({});
    try {
      const res = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });
      expect(res.statusCode).toBe(200);
      expect(recordUsage).not.toHaveBeenCalled();
      // And no throw: the storage object exists but was never asked to record.
      expect(storage).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it("does not record and does not throw when storage is absent entirely", async () => {
    // Pipeline built with no `storage` in ctx — every guard sees `!ctx.storage`.
    const app = Fastify({ logger: false });
    const pipeline = createRequestPipeline({
      config,
      log: app.log,
      getClient: () => fakeTransport(),
      unknownFieldCounters: new Map() as Map<string, UnknownFieldCounters>,
    });
    app.post("/", async (request: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => {
      // No workspace, and ctx has no storage.
      return pipeline.handle(openaiSurface, request, reply);
    });

    try {
      const stream = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", stream: true, messages: [{ role: "user", content: "hi" }] },
      });
      expect(stream.statusCode).toBe(200);

      const nonStream = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "hi" }] },
      });
      expect(nonStream.statusCode).toBe(200);
      // No storage to spy on; the invariant is "no throw, 200 both modes".
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Copilot-proxy raw CC streaming branch (`!surface.copilotStreamTranslator`):
// the `rawRecorded` guard must feed back from `onUsage` so the finally-fallback
// does not double-record. The surfaces above route through translator
// side-channels (or the direct-model path) and never reach this branch.
// ---------------------------------------------------------------------------

describe("request pipeline usage — copilot raw CC streaming branch", () => {
  it("records real tokens exactly once when a usage chunk is present (no spurious zero-token fallback)", async () => {
    // Regression for COM-763: the raw CC branch declared `rawRecorded` but
    // never flipped it to `true` after `onUsage` fired, so the finally-fallback
    // recorded a second zero-token entry. After the fix, `wrappedOnUsage` sets
    // `rawRecorded = true` and the fallback skips.
    const { storage, workspace } = await createTestWorkspace();
    const { app, recordUsage } = buildApp({
      storage,
      workspace,
      surface: openaiSurface,
      copilotProxyRegistry: fakeCopilotRegistry(COPILOT_STREAM_WITH_USAGE),
      allowedPrefixes: ["copilot-"],
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: COPILOT_MODEL_ID, stream: true, messages: [{ role: "user", content: "hi" }] },
      });
      expect(res.statusCode).toBe(200);
      // Exactly-once invariant: `onUsage` recorded the real tokens once and the
      // finally-fallback saw `rawRecorded === true` and skipped. Pre-fix this
      // asserted `toHaveBeenCalledTimes(2)`.
      expect(recordUsage).toHaveBeenCalledTimes(1);
      const [record] = recordUsage.mock.calls[0]!;
      expect(record).toMatchObject({
        workspaceId: workspace.id,
        model: COPILOT_MODEL_ID,
        // `translateCopilotUsage` maps input_tokens→prompt_tokens,
        // output_tokens→completion_tokens, total_tokens→total_tokens.
        promptTokens: 70,
        completionTokens: 80,
        totalTokens: 150,
      });
    } finally {
      await app.close();
    }
  });

  it("records a single zero-token entry via the fallback when no usage chunk is present", async () => {
    // Regression guard for the fix: when the copilot stream emits no usage, the
    // raw CC branch must still record exactly one zero-token entry through the
    // finally-fallback (rawRecorded stays false → fallback fires once).
    const { storage, workspace } = await createTestWorkspace();
    const { app, recordUsage } = buildApp({
      storage,
      workspace,
      surface: openaiSurface,
      copilotProxyRegistry: fakeCopilotRegistry(COPILOT_STREAM_NO_USAGE),
      allowedPrefixes: ["copilot-"],
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/",
        payload: { model: COPILOT_MODEL_ID, stream: true, messages: [{ role: "user", content: "hi" }] },
      });
      expect(res.statusCode).toBe(200);
      // No usage chunk → `onUsage` never fired → `rawRecorded` stays false →
      // the fallback records a single zero-token entry.
      expect(recordUsage).toHaveBeenCalledTimes(1);
      const [record] = recordUsage.mock.calls[0]!;
      expect(record).toMatchObject({
        workspaceId: workspace.id,
        model: COPILOT_MODEL_ID,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      });
    } finally {
      await app.close();
    }
  });
});
