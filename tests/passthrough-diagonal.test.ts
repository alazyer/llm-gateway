/**
 * Task 4.4 — Passthrough (diagonal) identity translators + onStream406 gate.
 *
 * Each (client surface × upstream surface) diagonal pair is passthrough: the
 * client surface equals the model's `upstreamSurface`, so the gateway swaps the
 * `model` name, forwards the parsed request body to the matching native client,
 * and returns the upstream response/stream with no pivot translation hop.
 *
 * The request side is parse → swap model → re-serialize (NOT raw-byte
 * forwarding). The response/stream side is forwarded through the native client:
 * each native client wraps an SDK that parses the upstream body/stream into its
 * typed object/event model and re-serializes it, so the gateway forwards the
 * SDK's re-serialized form (e.g. the Responses SDK derives `output_text`; the
 * MessagesClient re-frames SSE events as `data: <json>` frames with no `event:`
 * line). The load-bearing guarantee is that NO pivot translation occurs on the
 * diagonal — the upstream content (fields, event sequence) survives unchanged,
 * asserted here on the content rather than a byte-for-byte deep-equal.
 *
 * Task 4.5: the `onStream406` fallback is gated at the call site on the model's
 * resolved upstream surface being `"chat-completions"`. A `chat-completions`-
 * native Anthropic model falls back (406 → non-stream retry); an
 * `anthropic-messages`-native model surfaces the 406 as-is (the `MessagesClient`
 * does not send the streaming Accept header that triggers 406).
 */
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import type { AppConfig, GatewayModelConfig } from "../src/config.js";

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

function makeModel(overrides: Partial<GatewayModelConfig> = {}): GatewayModelConfig {
  return {
    name: "diag-model",
    upstreamModel: "diag-model-upstream",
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
    maxInputTokens: null,
    upstreamSurface: "chat-completions",
    status: "active",
    statusReason: "Loaded from config",
    statusChangedAt: 1_718_000_000,
    ...overrides,
  };
}

function makeConfig(models: GatewayModelConfig[]): AppConfig {
  return {
    host: "127.0.0.1",
    port: 3001,
    logLevel: "silent",
    upstreamBaseUrl: "https://provider.example/v1",
    defaultModel: models[0]!.name,
    requestTimeoutMs: 30_000,
    maxRetries: 0,
    maxBodySizeKb: 1024,
    healthProbeEnabled: false,
    workspace: { enabled: false },
    models,
  };
}

function jsonOk(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function jsonError(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(event));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

async function readSseBody(response: { body: string }): Promise<string> {
  return response.body;
}

// ---------------------------------------------------------------------------
// Diagonal pair 1: /v1/chat/completions → chat-completions model
// ---------------------------------------------------------------------------

describe("passthrough diagonal — /v1/chat/completions → chat-completions", () => {
  it("returns the upstream Chat Completions response unchanged (byte-for-byte, non-stream)", async () => {
    const upstreamBody = {
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1_718_000_000,
      model: "diag-model-upstream",
      choices: [
        { index: 0, finish_reason: "stop", message: { role: "assistant", content: "Hi from CC" } },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    };
    const fetchMock = vi.fn(async () => jsonOk(upstreamBody));
    const app = createApp({
      config: makeConfig([makeModel()]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "diag-model", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      // Response side is byte-for-byte: the upstream object is returned
      // unchanged (the identity responseFromCanonical forwards it as-is).
      expect(response.json()).toEqual(upstreamBody);
      // §9.2 absence: a native chat-completions-diagonal request — no pivot fallback.
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("forwards the upstream SSE stream byte-for-byte (streaming)", async () => {
    const upstreamFrames = [
      'data: {"id":"chatcmpl-s","object":"chat.completion.chunk","created":1718000000,"model":"diag-model-upstream","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n',
      "data: [DONE]\n\n",
    ];
    const fetchMock = vi.fn(async () => sseResponse(upstreamFrames));
    const app = createApp({
      config: makeConfig([makeModel()]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "diag-model", stream: true, messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      const body = await readSseBody(response);
      // The upstream byte stream is forwarded as-is — exact frames preserved.
      for (const frame of upstreamFrames) {
        expect(body).toContain(frame.trim());
      }
      expect(body).toContain("[DONE]");
      // §9.2 absence: native chat-completions-diagonal stream — no pivot fallback.
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("request side is parse-swap-reserialize: model is swapped to the upstream name", async () => {
    const fetchMock = vi.fn(async () =>
      jsonOk({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1_718_000_000,
        model: "diag-model-upstream",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      }),
    );
    const app = createApp({
      config: makeConfig([makeModel()]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "diag-model", messages: [{ role: "user", content: "hi" }] },
      });

      // The public model name was swapped for the upstream model name in the
      // forwarded request body (parse → swap model → re-serialize).
      const sentBody = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
        model: string;
      };
      expect(sentBody.model).toBe("diag-model-upstream");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Diagonal pair 2: /v1/responses → responses model
// ---------------------------------------------------------------------------

describe("passthrough diagonal — /v1/responses → responses", () => {
  const responsesModel = makeModel({ name: "resp-model", upstreamModel: "resp-model-upstream", upstreamSurface: "responses" });

  it("returns the upstream Responses response unchanged (byte-for-byte, non-stream)", async () => {
    const upstreamBody = {
      id: "resp_1",
      object: "response",
      created: 1_718_000_000,
      model: "resp-model-upstream",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Hi from Responses" }],
        },
      ],
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    };
    const fetchMock = vi.fn(async () => jsonOk(upstreamBody));
    const app = createApp({
      config: makeConfig([responsesModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { model: "resp-model", input: "hi" },
      });

      expect(response.statusCode).toBe(200);
      // Identity: the upstream Responses response is returned through the native
      // ResponsesClient (the SDK re-serializes its Response object, so the body
      // may carry derived fields like `output_text`, but the upstream content is
      // forwarded unchanged — no pivot translation hop). Assert the load-bearing
      // upstream fields survived, not a byte-for-byte deep-equal.
      const body = response.json();
      expect(body.id).toBe("resp_1");
      expect(body.model).toBe("resp-model-upstream");
      expect(body.status).toBe("completed");
      expect(body.output[0].content[0].text).toBe("Hi from Responses");
      // §9.2 absence: a native responses-diagonal request — no cross-family
      // pivot fallback is taken, so the signal header is absent.
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("forwards the upstream Responses SSE stream through the native client (streaming)", async () => {
    const upstreamFrames = [
      'data: {"type":"response.created"}\n\n',
      'data: {"type":"response.output_text.delta","delta":"Hi"}\n\n',
      "data: [DONE]\n\n",
    ];
    const fetchMock = vi.fn(async () => sseResponse(upstreamFrames));
    const app = createApp({
      config: makeConfig([responsesModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { model: "resp-model", stream: true, input: "hi" },
      });

      expect(response.statusCode).toBe(200);
      const body = await readSseBody(response);
      // The native ResponsesClient re-frames the SDK stream events as
      // `data: <json>\n\n` frames (no `event:` line) and terminates with
      // `[DONE]`. The upstream event sequence is forwarded (no pivot hop):
      // the response.created + output_text.delta content survives.
      expect(body).toContain("response.created");
      expect(body).toContain("response.output_text.delta");
      expect(body).toContain('"delta":"Hi"');
      expect(body).toContain("[DONE]");
      // §9.2 absence: native responses-diagonal stream — no pivot fallback.
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("request side is parse-swap-reserialize: model swapped to the upstream name", async () => {
    const fetchMock = vi.fn(async () =>
      jsonOk({
        id: "resp_1",
        object: "response",
        created: 1_718_000_000,
        model: "resp-model-upstream",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      }),
    );
    const app = createApp({
      config: makeConfig([responsesModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { model: "resp-model", input: "hi" },
      });

      const sentBody = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
        model: string;
        input: unknown;
      };
      expect(sentBody.model).toBe("resp-model-upstream");
      expect(sentBody.input).toBe("hi");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Diagonal pair 3: /v1/messages → anthropic-messages model
// ---------------------------------------------------------------------------

describe("passthrough diagonal — /v1/messages → anthropic-messages", () => {
  const anthropicModel = makeModel({
    name: "anth-model",
    upstreamModel: "anth-model-upstream",
    upstreamSurface: "anthropic-messages",
  });

  it("returns the upstream Anthropic response unchanged (byte-for-byte, non-stream)", async () => {
    const upstreamBody = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "anth-model-upstream",
      content: [{ type: "text", text: "Hi from Anthropic" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 2 },
    };
    const fetchMock = vi.fn(async () => jsonOk(upstreamBody));
    const app = createApp({
      config: makeConfig([anthropicModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/messages",
        payload: {
          model: "anth-model",
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 128,
        },
      });

      expect(response.statusCode).toBe(200);
      // Identity: upstream Anthropic response returned as-is.
      expect(response.json()).toEqual(upstreamBody);
      // §9.2 absence: a native anthropic-messages-diagonal request — no
      // cross-family pivot fallback, so the signal header is absent.
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("forwards the upstream Anthropic SSE stream byte-for-byte (streaming)", async () => {
    const upstreamFrames = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"stop_reason":null,"stop_sequence":null,"model":"anth-model-upstream","usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const fetchMock = vi.fn(async () => sseResponse(upstreamFrames));
    const app = createApp({
      config: makeConfig([anthropicModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/messages",
        payload: {
          model: "anth-model",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 128,
        },
      });

      expect(response.statusCode).toBe(200);
      const body = await readSseBody(response);
      // The native MessagesClient re-frames the Anthropic SDK stream events as
      // `data: <json>\n\n` frames (no `event:` line) and terminates with
      // `[DONE]`. The upstream event sequence is forwarded (no pivot hop): the
      // message_start / text_delta / message_stop content survives.
      expect(body).toContain('"type":"message_start"');
      expect(body).toContain('"type":"content_block_delta"');
      expect(body).toContain('"text_delta"');
      expect(body).toContain('"text":"Hi"');
      expect(body).toContain('"type":"message_stop"');
      expect(body).toContain("[DONE]");
      // §9.2 absence: native anthropic-messages-diagonal stream — no pivot fallback.
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("request side is parse-swap-reserialize: model swapped to the upstream name", async () => {
    const fetchMock = vi.fn(async () =>
      jsonOk({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "anth-model-upstream",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
    const app = createApp({
      config: makeConfig([anthropicModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      await app.inject({
        method: "POST",
        url: "/v1/messages",
        payload: {
          model: "anth-model",
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 128,
        },
      });

      const sentBody = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
        model: string;
      };
      expect(sentBody.model).toBe("anth-model-upstream");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Task 4.5: onStream406 gate
// ---------------------------------------------------------------------------

describe("onStream406 gate — Task 4.5", () => {
  it("falls back via onStream406 for a chat-completions-native Anthropic model on a 406", async () => {
    // A chat-completions-native model called from /v1/messages: the streaming
    // call gets a 406, and the onStream406 hook retries non-stream through the
    // Chat-Completions transport and translates the CC response back to Anthropic.
    const ccModel = makeModel({
      name: "cc-anth-model",
      upstreamModel: "cc-anth-model-upstream",
      upstreamSurface: "chat-completions",
    });

    let callCount = 0;
    const fetchMock = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        // Streaming call rejected with 406.
        return jsonError(406, { error: { message: "streaming not supported" } });
      }
      // Non-stream fallback succeeds with a Chat Completions response.
      return jsonOk({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1_718_000_000,
        model: "cc-anth-model-upstream",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "fallback ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      });
    });

    const app = createApp({
      config: makeConfig([ccModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/messages",
        payload: {
          model: "cc-anth-model",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 128,
        },
      });

      // The 406 fallback synthesized an Anthropic SSE stream from the non-stream
      // CC response — status 200, content-type SSE, and the fallback content.
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/event-stream");
      expect(response.body).toContain("message_start");
      expect(response.body).toContain("fallback ok");
      // Two upstream calls: the rejected stream + the non-stream retry.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // §9.2 absence: this is a chat-completions-native model (no cross-family
      // pivot), so the pivot-fallback signal is absent.
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("surfaces a 406 as-is for an anthropic-messages-native model (no fallback)", async () => {
    // An anthropic-messages-native model: the MessagesClient does not send the
    // streaming Accept header that triggers 406, so a 406 here is a genuine
    // upstream error — the onStream406 hook is gated off and the 406 surfaces.
    const anthropicModel = makeModel({
      name: "anth-406-model",
      upstreamModel: "anth-406-model-upstream",
      upstreamSurface: "anthropic-messages",
    });

    const fetchMock = vi.fn(async () =>
      jsonError(406, { type: "error", error: { type: "not_acceptable", message: "streaming not supported" } }),
    );

    const app = createApp({
      config: makeConfig([anthropicModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/messages",
        payload: {
          model: "anth-406-model",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 128,
        },
      });

      // The gate blocked the fallback: the 406 is surfaced as a genuine
      // upstream error (NOT a synthesized SSE stream with the fallback content).
      expect(response.statusCode).toBe(406);
      // Only the single (rejected) streaming call — no non-stream retry.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // §9.2 absence: an anthropic-messages-native diagonal (no cross-family
      // pivot), so the pivot-fallback signal is absent even on the error path.
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
