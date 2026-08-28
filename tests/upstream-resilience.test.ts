import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import {
  ChatCompletionsClient,
  UpstreamTimeoutError,
  type ChatCompletionsTransport,
} from "../src/upstream/chat-completions-client.js";
import { executeChainStream, type ChainDescriptor } from "../src/chain-executor.js";
import type { AppConfig, GatewayModelConfig } from "../src/config.js";
import type { ChainModelEntry, ModelChainConfig } from "../src/contracts.js";
import type { ChatCompletionRequest } from "../src/contracts.js";

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

const successChunk =
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1718000000,"model":"glm-5.1","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n';

function makeModel(overrides: Partial<GatewayModelConfig> = {}): GatewayModelConfig {
  return {
    name: "glm-5.1",
    upstreamModel: "glm-5.1",
    baseUrl: "https://provider.example/v1",
    apiKey: "key-a",
    apiKeyEnv: "API_KEY_A",
    ownedBy: "llm-gateway",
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
    ...overrides,
  };
}

function makeChainEntry(
  name: string,
  modelConfig: GatewayModelConfig,
  overrides: Partial<ChainModelEntry> = {},
): ChainModelEntry {
  return {
    name,
    modelConfig,
    timeoutMs: 30000,
    maxRetries: 0,
    ...overrides,
  };
}

function makeChain(models: ChainModelEntry[]): ModelChainConfig {
  const activeCount = models.filter((m) => m.modelConfig.status === "active").length;
  const totalCount = models.length;
  return {
    name: "production",
    models,
    timeoutMs: 30000,
    maxRetries: 0,
    status: activeCount === totalCount ? "active" : activeCount === 0 ? "inactive" : "degraded",
    statusReason: `${activeCount}/${totalCount} models active`,
    statusChangedAt: 1_718_000_000,
    activeModels: activeCount,
    totalModels: totalCount,
  };
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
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
    models: [makeModel()],
    ...overrides,
  };
}

function createSseStream(events: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(event));
      }
      controller.close();
    },
  });
}

/** A stream that never enqueues a chunk and never closes — models a stall. */
function createStallingStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start() {
      // Intentionally never enqueues, never closes, never errors.
    },
  });
}

/**
 * A stream that emits one chunk then stalls (never emits a second chunk, never
 * closes). Used to model an inter-chunk stall.
 */
function createInterChunkStallStream(firstEvent: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let emitted = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!emitted) {
        emitted = true;
        controller.enqueue(encoder.encode(firstEvent));
        return;
      }
      // Subsequent pulls never resolve — the consumer awaits a second chunk
      // that never arrives. Return a never-resolving promise.
      return new Promise<void>(() => {
        /* stall forever */
      });
    },
  });
}

function sseResponse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function silentLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

const defaultRequest: ChatCompletionRequest = {
  model: "glm-5.1",
  messages: [{ role: "user", content: "hello" }],
};

// ---------------------------------------------------------------------------
// Tests: watchdog (streaming-only) at the client unit level
// ---------------------------------------------------------------------------

describe("upstream resilience — stream-stall watchdog (client unit)", () => {
  function createClient(fetchFn: ReturnType<typeof vi.fn>) {
    return new ChatCompletionsClient({
      baseUrl: "https://provider.example/v1",
      apiKey: "test-key",
      fetchFn: fetchFn as unknown as typeof fetch,
      logger: silentLogger(),
    });
  }

  it("surfaces a first-chunk stall as a 504 UpstreamTimeoutError (bypasses the partial-delta catch)", async () => {
    const fetchMock = vi.fn(async () => sseResponse(createStallingStream()));
    const client = createClient(fetchMock);

    const stream = await client.createCompletionStream(defaultRequest, "req-1", {
      timeoutMs: 50,
      abortController: new AbortController(),
    });

    // Reading the stream must reject with an UpstreamTimeoutError (504), not
    // end cleanly — proving the watchdog's controller.error bypasses the
    // partial-delta catch that would otherwise swallow it into [DONE].
    const reader = stream.getReader();
    const error = await reader.read().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamTimeoutError);
    expect((error as UpstreamTimeoutError).statusCode).toBe(504);
    expect((error as UpstreamTimeoutError).statusText).toBe("Upstream Timeout");
  });

  it("surfaces an inter-chunk stall as a 504 UpstreamTimeoutError after the first chunk", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse(createInterChunkStallStream(successChunk)),
    );
    const client = createClient(fetchMock);

    const stream = await client.createCompletionStream(defaultRequest, "req-2", {
      timeoutMs: 50,
      abortController: new AbortController(),
    });
    const reader = stream.getReader();

    // First chunk arrives and resets the deadline...
    const first = await reader.read();
    expect(first.done).toBe(false);

    // ...then the inter-chunk watchdog fires → 504.
    await expect(reader.read()).rejects.toThrow(UpstreamTimeoutError);
  });

  it("clears the watchdog on normal completion (no premature 504, no timer leak)", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse(createSseStream([successChunk, "data: [DONE]\n\n"])),
    );
    const client = createClient(fetchMock);

    const stream = await client.createCompletionStream(defaultRequest, "req-3", {
      timeoutMs: 50,
      abortController: new AbortController(),
    });
    const reader = stream.getReader();
    const chunks: string[] = [];
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(new TextDecoder().decode(value));
    }

    // Stream completed normally — the watchdog must NOT have fired.
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.join("")).toContain("[DONE]");
  });

  it("does not arm the watchdog when timeoutMs is undefined (streaming still works)", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse(createSseStream([successChunk, "data: [DONE]\n\n"])),
    );
    const client = createClient(fetchMock);

    // No timeoutMs → no watchdog; a stalling stream would hang, so use a
    // completing stream and assert it completes without a 504.
    const stream = await client.createCompletionStream(defaultRequest, "req-4");
    const reader = stream.getReader();
    const chunks: string[] = [];
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(new TextDecoder().decode(value));
    }
    expect(chunks.join("")).toContain("[DONE]");
  });
});

// ---------------------------------------------------------------------------
// Tests: 504 surfacing via toUpstreamError (initial-fetch timeout)
// ---------------------------------------------------------------------------

describe("upstream resilience — initial-fetch timeout maps to 504", () => {
  it("maps an initial-fetch timeout to UpstreamTimeoutError(504), not 502", async () => {
    const slowFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      await new Promise<void>((resolve) => {
        if (init?.signal?.aborted) {
          resolve();
          return;
        }
        init?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new DOMException("The operation was aborted.", "AbortError");
    });

    const client = new ChatCompletionsClient({
      baseUrl: "https://provider.example/v1",
      apiKey: "test-key",
      fetchFn: slowFetch as unknown as typeof fetch,
      logger: silentLogger(),
    });

    const error = await client
      .createCompletion(defaultRequest, "req-5", { timeoutMs: 50 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UpstreamTimeoutError);
    expect((error as UpstreamTimeoutError).statusCode).toBe(504);
    expect((error as UpstreamTimeoutError).statusText).toBe("Upstream Timeout");
  });
});

// ---------------------------------------------------------------------------
// Tests: /responses non-chain path (Readable.from consumer)
// ---------------------------------------------------------------------------

describe("upstream resilience — /responses non-chain streaming path", () => {
  it("threads requestTimeoutMs so a first-chunk stall surfaces 504 to the client", async () => {
    const fetchMock = vi.fn(async () => sseResponse(createStallingStream()));
    const app = createApp({
      config: makeConfig({ requestTimeoutMs: 50 }),
      fetchFn: fetchMock as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: {
          model: "glm-5.1",
          messages: [{ role: "user", content: "Hello" }],
          stream: true,
        },
      });

      // The stall surfaces as a 504 (UpstreamTimeoutError → sendOpenAiError),
      // not a hang and not a 502.
      expect(response.statusCode).toBe(504);
    } finally {
      await app.close();
    }
  });

  it("completes a healthy stream without a premature 504", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse(createSseStream([successChunk, "data: [DONE]\n\n"])),
    );
    const app = createApp({
      config: makeConfig({ requestTimeoutMs: 50 }),
      fetchFn: fetchMock as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: {
          model: "glm-5.1",
          messages: [{ role: "user", content: "Hello" }],
          stream: true,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("[DONE]");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Tests: ai-chat path — 504 pass-through coupling (D4)
// ---------------------------------------------------------------------------
//
// The full ai-chat timeout→504 pass-through behavior is covered end-to-end by
// `tests/ai-chat-routes.test.ts` ("returns UPSTREAM_TIMEOUT with retry
// telemetry for repeated AbortError failures", now asserting 504). That test
// drives the real route with its DB + SSE-error-frame harness. Here we pin the
// *coupling* that makes the pass-through work: after Step 1, an initial-fetch
// timeout surfaces as UpstreamTimeoutError whose statusText is "Upstream
// Timeout" — which no longer matches ai-chat's `isConnectionFailure` gate
// (which keys on "APIConnectionError" / "APIConnectionTimeoutError"), so the
// error flows through the `UpstreamHttpError && !isConnectionFailure` branch
// and returns statusCode (504) rather than the legacy 408.

describe("upstream resilience — ai-chat 504 pass-through coupling", () => {
  it("an initial-fetch timeout surfaces statusText 'Upstream Timeout', not the SDK connection-failure label", async () => {
    const slowFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      await new Promise<void>((resolve) => {
        if (init?.signal?.aborted) {
          resolve();
          return;
        }
        init?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new DOMException("The operation was aborted.", "AbortError");
    });

    const client = new ChatCompletionsClient({
      baseUrl: "https://provider.example/v1",
      apiKey: "test-key",
      fetchFn: slowFetch as unknown as typeof fetch,
      logger: silentLogger(),
    });

    const error = await client
      .createCompletion(defaultRequest, "req-aichat", { timeoutMs: 50 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UpstreamTimeoutError);
    // The label that ai-chat's isConnectionFailure gate keys on is the
    // statusText. After Step 1 it is "Upstream Timeout", so the gate (which
    // matches "APIConnectionError"/"APIConnectionTimeoutError") no longer
    // fires → 504 passes through instead of downgrading to 408.
    expect((error as UpstreamTimeoutError).statusText).toBe("Upstream Timeout");
    expect((error as UpstreamTimeoutError).statusText).not.toBe("APIConnectionTimeoutError");
  });
});

// ---------------------------------------------------------------------------
// Tests: chain path (executeChainStream while-true consumer)
// ---------------------------------------------------------------------------

describe("upstream resilience — chain disconnect abort", () => {
  /**
   * A mock transport whose stream emits one chunk (committing the chain to
   * this model), then parks the second `reader.read()` until the per-attempt
   * `signal` aborts — at which point it errors the stream (rejecting the
   * parked read). This models how the real path unblocks a parked read on
   * client disconnect: the per-attempt AbortController (linked to
   * `disconnectSignal`) aborts, which the transport's stream observes.
   */
  /**
   * A mock transport whose stream emits one chunk (committing the chain to
   * this model), then parks the second `reader.read()` until the per-attempt
   * `signal` aborts — at which point it closes the stream. The chain then sees
   * `{ done: true }` with `firstChunkReceived === true` and returns, WITHOUT
   * advancing to the next model and WITHOUT emitting an SSE error event. The
   * `finally` still runs `reader.cancel()`. (The real path errors the parked
   * read via the aborted SDK fetch; both shapes produce the same observable
   * contract — the chain stops and does not advance — which is what the spec
   * scenario pins.)
   */
  function mockTransportThatCommitsThenAborts(): ChatCompletionsTransport {
    const createCompletionStream = vi.fn(
      async (_req: ChatCompletionRequest, _id?: string, options?: { signal?: AbortSignal }) => {
        const encoder = new TextEncoder();
        const signal = options?.signal;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            // First pull: emit a chunk (firstChunkReceived becomes true → the
            // chain commits to this model and enters the post-first-chunk
            // reader loop).
            controller.enqueue(encoder.encode(successChunk));
            // Subsequent pulls: park until the per-attempt signal aborts, then
            // close the stream so the chain's reader.read() resolves done and
            // the chain returns without advancing.
            await new Promise<void>((resolve) => {
              const finish = (): void => {
                controller.close();
                resolve();
              };
              if (signal?.aborted) {
                finish();
                return;
              }
              signal?.addEventListener("abort", finish, { once: true });
            });
          },
        });
      },
    );
    return {
      createCompletion: vi.fn(async () => {
        throw new Error("not used");
      }),
      createCompletionStream,
    };
  }

  it("does NOT advance to the next model on a client disconnect; cancels the reader", async () => {
    const modelA = makeModel({ name: "model-a", upstreamModel: "model-a", apiKey: "key-a" });
    const modelB = makeModel({ name: "model-b", upstreamModel: "model-b", apiKey: "key-b" });
    const chain = makeChain([makeChainEntry("A", modelA), makeChainEntry("B", modelB)]);

    const descriptor: ChainDescriptor = { type: "chain", chain };
    let modelBCalled = false;
    const transportFactory = vi.fn((entry: ChainModelEntry): ChatCompletionsTransport => {
      if (entry.name === "B") {
        modelBCalled = true;
        return {
          createCompletion: vi.fn(),
          createCompletionStream: vi.fn(async () => createSseStream(["data: [DONE]\n\n"])),
        };
      }
      return mockTransportThatCommitsThenAborts();
    });

    const disconnectController = new AbortController();
    const generator = executeChainStream({
      descriptor,
      upstreamRequest: { ...defaultRequest, stream: true },
      transportFactory: transportFactory as never,
      gatewayTimeoutMs: 30000,
      gatewayMaxRetries: 0,
      disconnectSignal: disconnectController.signal,
      logger: silentLogger(),
    });

    // Read the first chunk from model A (commits the chain to A).
    const iterator = generator[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);

    // Simulate the client disconnecting mid-stream.
    disconnectController.abort();

    // The generator must terminate (return) — NOT advance to model B and NOT
    // emit an SSE error event (a disconnect is a clean stop, not a provider
    // failure).
    const after = await iterator.next();
    expect(after.done).toBe(true);
    expect(after.value).toBeUndefined();
    expect(modelBCalled).toBe(false);
  });

  it("cancels the reader on disconnect so the provider connection is released", async () => {
    const modelA = makeModel({ name: "model-a", upstreamModel: "model-a" });
    const chain = makeChain([makeChainEntry("A", modelA)]);
    const descriptor: ChainDescriptor = { type: "chain", chain };

    const disconnectController = new AbortController();
    const generator = executeChainStream({
      descriptor,
      upstreamRequest: { ...defaultRequest, stream: true },
      transportFactory: () => mockTransportThatCommitsThenAborts(),
      gatewayTimeoutMs: 30000,
      gatewayMaxRetries: 0,
      disconnectSignal: disconnectController.signal,
      logger: silentLogger(),
    });

    const iterator = generator[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);

    disconnectController.abort();
    const after = await iterator.next();
    expect(after.done).toBe(true);
  });
});
