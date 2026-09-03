/**
 * Task 5.4 — Cross-surface reverse-translation tests.
 *
 * Two v1 MUST-ship-native cross-surface pairs (a `chat-completions` client
 * surface calling a non-`chat-completions`-native upstream model) translate
 * through the model's native surface — NOT through the Chat-Completions pivot.
 * Asserts field-level parity for:
 *
 *  - CC-client ↔ responses-upstream: `buildResponsesRequestFromChatCompletion`
 *    (CC req → Responses req) + `translateResponsesResponseToChatCompletion`
 *    (Responses resp → CC resp).
 *  - CC-client ↔ anthropic-messages-upstream:
 *    `buildAnthropicRequestFromChatCompletion` (CC req → Anthropic req) +
 *    `translateAnthropicResponseToChatCompletion` (Anthropic resp → CC resp).
 *
 * And no-regression for the four deferred cross-family pairs (Responses-client↔
 * anthropic-messages-upstream, anthropic-messages-client↔responses-upstream):
 * they fall back to the Chat-Completions pivot path with an OBSERVABLE signal in
 * v1 — an `x-pivot-fallback: true` response header and a `log.warn` mark the
 * native path was skipped (§9.1 / §9.2).
 */
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import type { AppConfig, GatewayModelConfig } from "../src/config.js";
import { buildAnthropicRequestFromChatCompletion } from "../src/translation/anthropic/request.js";
import { translateAnthropicResponseToChatCompletion } from "../src/translation/anthropic/response.js";
import { buildResponsesRequestFromChatCompletion } from "../src/translation/request.js";
import { translateResponsesResponseToChatCompletion } from "../src/translation/response.js";
import type {
  AnthropicMessageResponse,
  ChatCompletionRequest,
  ChatCompletionResponse,
} from "../src/contracts.js";

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

function makeModel(overrides: Partial<GatewayModelConfig> = {}): GatewayModelConfig {
  return {
    name: "x-model",
    upstreamModel: "x-model-upstream",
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

// ---------------------------------------------------------------------------
// v1 native pair 1: CC-client ↔ responses-upstream (field-level parity)
// ---------------------------------------------------------------------------

describe("CC ↔ Responses reverse translators — field-level parity", () => {
  it("buildResponsesRequestFromChatCompletion maps messages, tools, and sampling", () => {
    const ccRequest: ChatCompletionRequest = {
      model: "public-model",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "Hello" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "search", arguments: '{"q":"x"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "result" },
      ],
      temperature: 0.5,
      top_p: 0.9,
      max_completion_tokens: 256,
      tools: [
        { type: "function", function: { name: "search", description: "Search", parameters: { type: "object" } } },
      ],
      tool_choice: { type: "function", function: { name: "search" } },
      parallel_tool_calls: true,
      user: "user-1",
    };

    const responsesRequest = buildResponsesRequestFromChatCompletion({
      ...ccRequest,
      model: "upstream-model",
    });

    // System messages → instructions.
    expect(responsesRequest.instructions).toBe("You are helpful.");
    // User/assistant/tool messages → input[] items. The assistant message had
    // null content + a tool_call, so it emits a function_call item (no text
    // message item); the tool-role message emits a function_call_output item.
    expect(responsesRequest.input).toEqual([
      { type: "message", role: "user", content: "Hello" },
      { type: "function_call", id: "call_1", call_id: "call_1", name: "search", arguments: '{"q":"x"}' },
      { type: "function_call_output", call_id: "call_1", output: "result" },
    ]);
    // model swapped, max_output_tokens renamed, tools/tool_choice reshaped,
    // sampling + user + parallel_tool_calls forwarded.
    expect(responsesRequest.model).toBe("upstream-model");
    expect(responsesRequest.max_output_tokens).toBe(256);
    expect(responsesRequest.temperature).toBe(0.5);
    expect(responsesRequest.top_p).toBe(0.9);
    expect(responsesRequest.user).toBe("user-1");
    expect(responsesRequest.parallel_tool_calls).toBe(true);
    expect(responsesRequest.tools).toEqual([
      { type: "function", name: "search", description: "Search", parameters: { type: "object" } },
    ]);
    expect(responsesRequest.tool_choice).toEqual({ type: "function", name: "search" });
  });

  it("translateResponsesResponseToChatCompletion maps output items and usage", () => {
    const responsesResponse = {
      id: "resp_1",
      object: "response",
      created_at: 1_718_000_000,
      model: "upstream-model",
      status: "completed",
      output: [
        {
          type: "message",
          id: "resp_1:output:0",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: "Hello back" }],
        },
      ],
      output_text: "Hello back",
      usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
    };

    const ccResponse = translateResponsesResponseToChatCompletion(
      responsesResponse,
      { model: "public-model" },
    );

    expect(ccResponse.id).toBe("resp_1");
    expect(ccResponse.object).toBe("chat.completion");
    expect(ccResponse.created).toBe(1_718_000_000);
    expect(ccResponse.model).toBe("public-model");
    expect(ccResponse.choices[0].message.role).toBe("assistant");
    expect(ccResponse.choices[0].message.content).toBe("Hello back");
    expect(ccResponse.choices[0].finish_reason).toBe("stop");
    expect(ccResponse.usage).toEqual({ prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });
  });

  it("marks finish_reason as tool_calls when the Responses output carries a function_call", () => {
    const responsesResponse = {
      id: "resp_2",
      object: "response",
      created_at: 1_718_000_000,
      model: "upstream-model",
      status: "completed",
      output: [
        {
          type: "function_call",
          id: "resp_2:output:0",
          status: "completed",
          call_id: "call_1",
          name: "search",
          arguments: '{"q":"x"}',
        },
      ],
      output_text: "",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };

    const ccResponse = translateResponsesResponseToChatCompletion(responsesResponse);
    expect(ccResponse.choices[0].finish_reason).toBe("tool_calls");
    expect(ccResponse.choices[0].message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "search", arguments: '{"q":"x"}' } },
    ]);
  });
});

// ---------------------------------------------------------------------------
// v1 native pair 2: CC-client ↔ anthropic-messages-upstream (field-level parity)
// ---------------------------------------------------------------------------

describe("CC ↔ Anthropic reverse translators — field-level parity", () => {
  it("buildAnthropicRequestFromChatCompletion maps messages, tools, and sampling", () => {
    const ccRequest: ChatCompletionRequest = {
      model: "public-model",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "Hello" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "search", arguments: '{"q":"x"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "result" },
      ],
      temperature: 0.5,
      top_p: 0.9,
      max_completion_tokens: 256,
      tools: [
        { type: "function", function: { name: "search", description: "Search", parameters: { type: "object" } } },
      ],
      tool_choice: { type: "function", function: { name: "search" } },
      stop: ["END"],
      user: "user-1",
    };

    const anthropicRequest = buildAnthropicRequestFromChatCompletion({
      ...ccRequest,
      model: "upstream-model",
    });

    expect(anthropicRequest.model).toBe("upstream-model");
    expect(anthropicRequest.system).toBe("You are helpful.");
    // System messages were extracted into `system`; the remaining messages
    // carry the user + assistant(tool_use) + user(tool_result) sequence.
    expect(anthropicRequest.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_1", name: "search", input: { q: "x" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "result" }],
      },
    ]);
    expect(anthropicRequest.max_tokens).toBe(256);
    expect(anthropicRequest.temperature).toBe(0.5);
    expect(anthropicRequest.top_p).toBe(0.9);
    expect(anthropicRequest.stop_sequences).toEqual(["END"]);
    expect(anthropicRequest.metadata).toEqual({ user_id: "user-1" });
    expect(anthropicRequest.tools).toEqual([
      { name: "search", description: "Search", input_schema: { type: "object" } },
    ]);
    expect(anthropicRequest.tool_choice).toEqual({ type: "tool", name: "search" });
  });

  it("applies a default max_tokens when the CC request omits max_completion_tokens", () => {
    const anthropicRequest = buildAnthropicRequestFromChatCompletion({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
    });
    // Anthropic requires max_tokens; a conservative default is applied.
    expect(typeof anthropicRequest.max_tokens).toBe("number");
    expect(anthropicRequest.max_tokens).toBeGreaterThan(0);
  });

  it("translateAnthropicResponseToChatCompletion maps content blocks and usage", () => {
    const anthropicResponse: AnthropicMessageResponse = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "upstream-model",
      content: [{ type: "text", text: "Hello back" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 4 },
    };

    const ccResponse = translateAnthropicResponseToChatCompletion(anthropicResponse, {
      model: "public-model",
    });

    expect(ccResponse.id).toBe("msg_1");
    expect(ccResponse.object).toBe("chat.completion");
    expect(ccResponse.model).toBe("public-model");
    expect(ccResponse.choices[0].message.role).toBe("assistant");
    expect(ccResponse.choices[0].message.content).toBe("Hello back");
    expect(ccResponse.choices[0].finish_reason).toBe("stop");
    expect(ccResponse.usage).toEqual({ prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });
  });

  it("maps an Anthropic tool_use block to a CC tool_calls entry (finish_reason tool_calls)", () => {
    const anthropicResponse: AnthropicMessageResponse = {
      id: "msg_2",
      type: "message",
      role: "assistant",
      model: "upstream-model",
      content: [
        { type: "text", text: "Calling tool" },
        { type: "tool_use", id: "call_1", name: "search", input: { q: "x" } },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };

    const ccResponse = translateAnthropicResponseToChatCompletion(anthropicResponse);
    expect(ccResponse.choices[0].finish_reason).toBe("tool_calls");
    expect(ccResponse.choices[0].message.content).toBe("Calling tool");
    expect(ccResponse.choices[0].message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "search", arguments: '{"q":"x"}' } },
    ]);
  });
});

// ---------------------------------------------------------------------------
// No-regression: the four deferred cross-family pairs fall back to the CC pivot
// with an OBSERVABLE signal in v1 — an `x-pivot-fallback: true` response header
// and a `log.warn` (§9.1 / §9.2).
// ---------------------------------------------------------------------------

describe("cross-family pairs — pivot fallback is observable (v1)", () => {
  it("/v1/responses → anthropic-messages-upstream falls back to the CC pivot with an observable signal", async () => {
    // The model declares an anthropic-messages upstream, but the client surface
    // is /v1/responses — a cross-family pair with no native translator in v1.
    // The gateway falls back to the CC pivot: Responses → CC request, CC
    // upstream call (a ChatCompletionsClient), CC → Responses response.
    const crossModel = makeModel({
      name: "cross-resp-anth",
      upstreamModel: "cross-resp-anth-upstream",
      upstreamSurface: "anthropic-messages",
    });

    const fetchMock = vi.fn(async () =>
      jsonOk({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1_718_000_000,
        model: "cross-resp-anth-upstream",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "pivot ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      }),
    );
    const app = createApp({
      config: makeConfig([crossModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    // §9.1: the pivot fallback emits a `log.warn` carrying the resolved surface
    // and the model's declared upstream surface (best-effort spy — the
    // `x-pivot-fallback` header below is the primary asserted signal).
    const warnSpy = vi.spyOn(app.log, "warn");

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { model: "cross-resp-anth", input: "hi" },
      });

      // Served correctly via the pivot (a Responses-shaped response).
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.object).toBe("response");
      expect(body.output_text).toBe("pivot ok");
      // §9.2: the fallback is observable — the pivot-fallback header is set.
      expect(response.headers["x-upstream-surface-used"]).toBeUndefined();
      expect(response.headers["x-pivot-fallback"]).toBe("true");
      // §9.1: a warn log marks the native path was skipped.
      expect(warnSpy).toHaveBeenCalled();
      const pivotWarn = warnSpy.mock.calls.find(
        (call) => typeof call[1] === "string" && call[1].includes("Cross-family pivot fallback"),
      );
      expect(pivotWarn?.[0]).toMatchObject({
        declaredUpstreamSurface: "anthropic-messages",
        resolvedSurface: "chat-completions",
      });
    } finally {
      await app.close();
    }
  });

  it("/v1/messages → responses-upstream falls back to the CC pivot with an observable signal", async () => {
    const crossModel = makeModel({
      name: "cross-anth-resp",
      upstreamModel: "cross-anth-resp-upstream",
      upstreamSurface: "responses",
    });

    const fetchMock = vi.fn(async () =>
      jsonOk({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1_718_000_000,
        model: "cross-anth-resp-upstream",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "pivot ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      }),
    );
    const app = createApp({
      config: makeConfig([crossModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    const warnSpy = vi.spyOn(app.log, "warn");

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/messages",
        payload: { model: "cross-anth-resp", messages: [{ role: "user", content: "hi" }], max_tokens: 128 },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      // Served correctly via the pivot (an Anthropic-shaped response).
      expect(body.type).toBe("message");
      expect(body.content[0].text).toBe("pivot ok");
      // §9.2: the fallback is observable — the pivot-fallback header is set.
      expect(response.headers["x-upstream-surface-used"]).toBeUndefined();
      expect(response.headers["x-pivot-fallback"]).toBe("true");
      // §9.1: a warn log marks the native path was skipped.
      expect(warnSpy).toHaveBeenCalled();
      const pivotWarn = warnSpy.mock.calls.find(
        (call) => typeof call[1] === "string" && call[1].includes("Cross-family pivot fallback"),
      );
      expect(pivotWarn?.[0]).toMatchObject({
        declaredUpstreamSurface: "responses",
        resolvedSurface: "chat-completions",
      });
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Integration: a CC-client request to a responses-native model translates
// through the native Responses surface end-to-end (no pivot hop).
// ---------------------------------------------------------------------------

describe("CC-client → responses-upstream — integration (native, no pivot)", () => {
  it("translates a /v1/chat/completions request to a Responses upstream and back", async () => {
    const responsesModel = makeModel({
      name: "native-resp",
      upstreamModel: "native-resp-upstream",
      upstreamSurface: "responses",
    });

    // The upstream Responses response (returned by the mocked fetch the
    // ResponsesClient calls).
    const fetchMock = vi.fn(async () =>
      jsonOk({
        id: "resp_1",
        object: "response",
        created_at: 1_718_000_000,
        model: "native-resp-upstream",
        status: "completed",
        output: [
          {
            type: "message",
            id: "resp_1:output:0",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: "native response" }],
          },
        ],
        output_text: "native response",
        usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
      }),
    );
    const app = createApp({
      config: makeConfig([responsesModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "native-resp", messages: [{ role: "user", content: "hi" }] },
      });

      // The CC client receives a Chat Completions response translated from the
      // native Responses upstream (no pivot hop to the model — the model's
      // native surface IS responses).
      expect(response.statusCode).toBe(200);
      const body = response.json() as ChatCompletionResponse;
      expect(body.object).toBe("chat.completion");
      expect(body.choices[0].message.content).toBe("native response");
      expect(body.usage?.prompt_tokens).toBe(2);
      expect(body.usage?.completion_tokens).toBe(3);
      // §9.2 absence: this is a native CC↔responses pivot (the CC-client
      // surface against a responses-native model), NOT a cross-family fallback,
      // so the pivot-fallback signal is absent.
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Integration: a CC-client request to an anthropic-messages-native model
// translates through the native Anthropic surface end-to-end (no pivot hop).
// ---------------------------------------------------------------------------

describe("CC-client → anthropic-messages-upstream — integration (native, no pivot)", () => {
  it("translates a /v1/chat/completions request to an Anthropic upstream and back", async () => {
    const anthropicModel = makeModel({
      name: "native-anth",
      upstreamModel: "native-anth-upstream",
      upstreamSurface: "anthropic-messages",
    });

    const fetchMock = vi.fn(async () =>
      jsonOk({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "native-anth-upstream",
        content: [{ type: "text", text: "native anthropic response" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
    );
    const app = createApp({
      config: makeConfig([anthropicModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "native-anth", messages: [{ role: "user", content: "hi" }] },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as ChatCompletionResponse;
      expect(body.object).toBe("chat.completion");
      expect(body.choices[0].message.content).toBe("native anthropic response");
      expect(body.usage?.prompt_tokens).toBe(2);
      expect(body.usage?.completion_tokens).toBe(3);
      // §9.2 absence: native CC↔anthropic-messages pivot, NOT a cross-family
      // fallback — the pivot-fallback signal is absent.
      expect(response.headers["x-pivot-fallback"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// translation-fidelity (gap 1–3): reject Responses-only fields on the CC pivot
// path; passthrough on the Responses-native diagonal; log+drop `store` (gap 3).
// ---------------------------------------------------------------------------

describe("Responses-only fields — per-target reject / drop / passthrough", () => {
  it("rejects `reasoning` with 400 on the chat-completions pivot path", async () => {
    const ccModel = makeModel({ name: "cc-model", upstreamSurface: "chat-completions" });
    const fetchMock = vi.fn(async () => jsonOk({}));
    const app = createApp({
      config: makeConfig([ccModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { model: "cc-model", input: "hi", reasoning: { effort: "high" } },
      });
      expect(response.statusCode).toBe(400);
      const body = response.json();
      // The error body identifies the unsupported field.
      expect(body.field).toBe("reasoning");
      expect(body.error).toMatch(/reasoning/);
      // Upstream was never called — the request was rejected before dispatch.
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("rejects `include` with 400 on the chat-completions pivot path", async () => {
    const ccModel = makeModel({ name: "cc-model-2", upstreamSurface: "chat-completions" });
    const fetchMock = vi.fn(async () => jsonOk({}));
    const app = createApp({
      config: makeConfig([ccModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { model: "cc-model-2", input: "hi", include: ["file_search_call.results"] },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().field).toBe("include");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("passes `reasoning` through on the Responses-native diagonal (no reject, no drop)", async () => {
    const respModel = makeModel({ name: "resp-model", upstreamSurface: "responses" });
    const fetchMock = vi.fn(async () =>
      jsonOk({
        id: "resp-1",
        object: "response",
        created_at: 1_718_000_000,
        model: "resp-model",
        status: "completed",
        output: [],
        output_text: "ok",
        parallel_tool_calls: false,
        tool_choice: "none",
      }),
    );
    const app = createApp({
      config: makeConfig([respModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { model: "resp-model", input: "hi", reasoning: { effort: "high" } },
      });
      expect(response.statusCode).toBe(200);
      // The diagonal forwards the request to the upstream; the field survives.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("logs + drops `store` on the chat-completions pivot (no 400)", async () => {
    const ccModel = makeModel({ name: "cc-store", upstreamSurface: "chat-completions" });
    const fetchMock = vi.fn(async () =>
      jsonOk({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1_718_000_000,
        model: "cc-store",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    const app = createApp({
      config: makeConfig([ccModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    const warnSpy = vi.spyOn(app.log, "warn");
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { model: "cc-store", input: "hi", store: false },
      });
      expect(response.statusCode).toBe(200);
      const storeWarn = warnSpy.mock.calls.find(
        (call) =>
          typeof call[0] === "object" && call[0] !== null && (call[0] as { field?: string }).field === "store",
      );
      expect(storeWarn).toBeTruthy();
      expect((storeWarn![0] as { upstreamSurface: string }).upstreamSurface).toBe("chat-completions");
    } finally {
      await app.close();
    }
  });

  it("logs + drops `store` on the anthropic-messages cross-surface target", async () => {
    const crossModel = makeModel({ name: "cc-store-anth", upstreamSurface: "anthropic-messages" });
    const fetchMock = vi.fn(async () =>
      jsonOk({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1_718_000_000,
        model: "cc-store-anth",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    const app = createApp({
      config: makeConfig([crossModel]),
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    const warnSpy = vi.spyOn(app.log, "warn");
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: { model: "cc-store-anth", input: "hi", store: true },
      });
      expect(response.statusCode).toBe(200);
      const storeWarn = warnSpy.mock.calls.find(
        (call) =>
          typeof call[0] === "object" && call[0] !== null && (call[0] as { field?: string }).field === "store",
      );
      expect(storeWarn).toBeTruthy();
    } finally {
      await app.close();
    }
  });
});
