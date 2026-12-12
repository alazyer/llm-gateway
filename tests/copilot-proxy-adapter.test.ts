/**
 * Unit tests for the copilot-proxy → Chat-Completions pivot adapter
 * (`src/routes/copilot-proxy-adapter.ts`).
 *
 * Coverage bar: every exported symbol gets ≥1 happy-path + ≥1 edge/error case.
 * Uses a `PipelineContext` stub and `CopilotProxyRequestHandle` stubs (plain
 * `{ events: asyncIterable }`). Convention source: `tests/circuit-breaker.test.ts`.
 */
import { describe, expect, it } from "vitest";

import type { ChatCompletionRequest } from "../src/contracts.js";
import type {
  CopilotProxyRequestHandle,
  CopilotProxyStreamMessage,
  RegisteredCopilotProxyModel,
} from "../src/copilot-proxy/registry.js";
import { RouteError } from "../src/errors.js";
import type { PipelineContext } from "../src/routes/request-pipeline.js";
import {
  collectCopilotCompletion,
  createCopilotChatCompletionChunk,
  createCopilotChatCompletionStream,
  dispatchCopilotProxyRequest,
  getAllowedCopilotPrefixes,
  getCopilotErrorStatus,
  getCopilotProxyModelOrThrow,
  isAllowedCopilotProxyModel,
  translateCopilotUsage,
} from "../src/routes/copilot-proxy-adapter.js";

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

/** Build a handle from an in-memory message list. */
function makeHandle(messages: CopilotProxyStreamMessage[]): CopilotProxyRequestHandle {
  return {
    connectionId: "conn-1",
    events: (async function* () {
      for (const m of messages) yield m;
    })(),
    cancel: () => {},
  };
}

function makeCopilotModel(overrides: Partial<RegisteredCopilotProxyModel> & { id: string }): RegisteredCopilotProxyModel {
  return {
    name: overrides.name ?? overrides.id,
    nativeId: overrides.nativeId ?? overrides.id,
    source: overrides.source ?? "vscode-copilot",
    capabilities: overrides.capabilities ?? {
      supports_streaming: true,
      supports_tools: true,
      supports_usage: true,
      supports_progress: false,
    },
    connectionId: overrides.connectionId ?? "conn-1",
    created: overrides.created ?? 1_700_000_000,
    ...overrides,
  };
}

/**
 * Minimal PipelineContext. `getEffectiveRequestedModel` reads `config.defaultModel`,
 * `config.models`, and the requested model — stub `config` so the requested model
 * passes through unchanged.
 */
function makeCtx(overrides: Partial<PipelineContext> = {}): PipelineContext {
  return {
    config: {
      host: "localhost",
      port: 3000,
      logLevel: "info",
      upstreamBaseUrl: "https://upstream",
      requestTimeoutMs: 30_000,
      maxRetries: 0,
      maxBodySizeKb: 1024,
      healthProbeEnabled: false,
      workspace: { enabled: false },
      rateLimitRpm: 0,
      circuitBreakerFailureThreshold: 5,
      circuitBreakerCooldownMs: 30_000,
      rateLimitMapMaxEntries: 10_000,
      healthProbeQuorum: "all",
      models: [],
      modelChains: [],
    },
    log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {} } as never,
    unknownFieldCounters: new Map(),
    getClient: () => ({}) as never,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// translateCopilotUsage
// ---------------------------------------------------------------------------

describe("translateCopilotUsage", () => {
  it("happy-path: maps input/output/total to prompt/completion/total tokens", () => {
    expect(translateCopilotUsage({ input_tokens: 10, output_tokens: 5, total_tokens: 15 })).toEqual({
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    });
  });

  it("edge: undefined usage → undefined", () => {
    expect(translateCopilotUsage(undefined)).toBeUndefined();
  });

  it("edge: total_tokens undefined falls back to input + output", () => {
    expect(translateCopilotUsage({ input_tokens: 7, output_tokens: 3 })).toEqual({
      prompt_tokens: 7,
      completion_tokens: 3,
      total_tokens: 10,
    });
  });

  it("edge: zero usage → zeros", () => {
    expect(translateCopilotUsage({ input_tokens: 0, output_tokens: 0, total_tokens: 0 })).toEqual({
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// getCopilotErrorStatus
// ---------------------------------------------------------------------------

describe("getCopilotErrorStatus", () => {
  it("returns the error.status for a stream_error that carries one", () => {
    const message = { type: "stream_error" as const, id: "1", error: { code: "x", message: "boom", status: 429 }, partial: false };
    expect(getCopilotErrorStatus(message)).toBe(429);
  });

  it("returns 502 for a stream_error without a status", () => {
    const message = { type: "stream_error" as const, id: "1", error: { code: "x", message: "boom" }, partial: false };
    expect(getCopilotErrorStatus(message)).toBe(502);
  });

  it("returns 502 for non-stream_error message types", () => {
    const message = { type: "stream_done" as const, id: "1" };
    expect(getCopilotErrorStatus(message)).toBe(502);
  });
});

// ---------------------------------------------------------------------------
// createCopilotChatCompletionChunk
// ---------------------------------------------------------------------------

describe("createCopilotChatCompletionChunk", () => {
  it("happy-path: stream_delta text → chunk with delta.content", () => {
    const chunk = createCopilotChatCompletionChunk(
      "glm-5.1",
      { type: "stream_delta", id: "1", content_type: "text", content: "Hi" },
      "chatcmpl-1",
      1_700_000_000,
    );
    expect(chunk.object).toBe("chat.completion.chunk");
    expect(chunk.model).toBe("glm-5.1");
    expect(chunk.choices[0]!.delta).toEqual({ content: "Hi" });
    expect(chunk.choices[0]!.finish_reason).toBeNull();
  });

  it("happy-path: stream_delta tool_call → chunk with delta.tool_calls", () => {
    const chunk = createCopilotChatCompletionChunk(
      "glm-5.1",
      { type: "stream_delta", id: "1", content_type: "tool_call", content: { index: 0, id: "call_1" } },
      "chatcmpl-1",
      1,
    );
    expect(chunk.choices[0]!.delta.tool_calls).toEqual([{ index: 0, id: "call_1" }]);
    expect(chunk.choices[0]!.finish_reason).toBeNull();
  });

  it("happy-path: stream_done → finish_reason stop + usage", () => {
    const chunk = createCopilotChatCompletionChunk(
      "glm-5.1",
      { type: "stream_done", id: "1", usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } },
      "chatcmpl-1",
      1,
    );
    expect(chunk.choices[0]!.finish_reason).toBe("stop");
    expect(chunk.choices[0]!.delta).toEqual({});
    expect(chunk.usage).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
  });

  it("edge: unknown content_type → empty delta, finish_reason null, no throw", () => {
    const chunk = createCopilotChatCompletionChunk(
      "glm-5.1",
      { type: "stream_delta", id: "1", content_type: "progress", content: { message: "thinking" } },
      "chatcmpl-1",
      1,
    );
    expect(chunk.choices[0]!.delta).toEqual({});
    expect(chunk.choices[0]!.finish_reason).toBeNull();
  });

  it("error: stream_error → throws RouteError", () => {
    expect(() =>
      createCopilotChatCompletionChunk(
        "glm-5.1",
        { type: "stream_error", id: "1", error: { code: "x", message: "boom", status: 500 }, partial: false },
        "chatcmpl-1",
        1,
      ),
    ).toThrow(RouteError);
  });
});

// ---------------------------------------------------------------------------
// createCopilotChatCompletionStream
// ---------------------------------------------------------------------------

describe("createCopilotChatCompletionStream", () => {
  it("happy-path: text deltas + stream_done → data frames ending with [DONE]", async () => {
    const handle = makeHandle([
      { type: "stream_delta", id: "1", content_type: "text", content: "Hel" },
      { type: "stream_delta", id: "1", content_type: "text", content: "lo" },
      { type: "stream_done", id: "1", usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } },
    ]);

    const frames: string[] = [];
    for await (const frame of createCopilotChatCompletionStream(handle, "glm-5.1")) {
      frames.push(frame);
    }

    expect(frames.length).toBeGreaterThanOrEqual(3);
    expect(frames.at(-1)).toBe("data: [DONE]\n\n");
    expect(frames[0]).toContain("data: ");
    expect(frames[0]).toContain("chat.completion.chunk");
  });

  it("edge: stream_done only → terminal chunk + [DONE]", async () => {
    const handle = makeHandle([{ type: "stream_done", id: "1" }]);
    const frames: string[] = [];
    for await (const frame of createCopilotChatCompletionStream(handle, "glm-5.1")) {
      frames.push(frame);
    }
    expect(frames).toHaveLength(2);
    expect(frames[0]).toContain('"finish_reason":"stop"');
    expect(frames[1]).toBe("data: [DONE]\n\n");
  });

  it("edge: usage/progress deltas are skipped (no chunk emitted) and usage delta carries into stream_done", async () => {
    const handle = makeHandle([
      { type: "stream_delta", id: "1", content_type: "usage", content: { input_tokens: 4, output_tokens: 6, total_tokens: 10 } },
      { type: "stream_delta", id: "1", content_type: "progress", content: { message: "thinking" } },
      { type: "stream_done", id: "1" },
    ]);
    const frames: string[] = [];
    for await (const frame of createCopilotChatCompletionStream(handle, "glm-5.1")) {
      frames.push(frame);
    }
    // Only the stream_done chunk + [DONE] terminator — no frames for usage/progress.
    expect(frames).toHaveLength(2);
    const terminalChunk = JSON.parse(frames[0]!.replace(/^data:\s*/, ""));
    expect(terminalChunk.usage).toEqual({
      prompt_tokens: 4,
      completion_tokens: 6,
      total_tokens: 10,
    });
  });

  it("cancels handle when stream consumer breaks before stream_done", async () => {
    let cancelled = false;
    const base = makeHandle([
      { type: "stream_delta", id: "1", content_type: "text", content: "Part 1" },
      { type: "stream_delta", id: "1", content_type: "text", content: "Part 2" },
      { type: "stream_done", id: "1" },
    ]);
    const handle: CopilotProxyRequestHandle = {
      ...base,
      cancel: () => {
        cancelled = true;
      },
    };

    for await (const _frame of createCopilotChatCompletionStream(handle, "glm-5.1")) {
      break;
    }

    expect(cancelled).toBe(true);
  });

  it("does not cancel handle when stream completes normally with stream_done", async () => {
    let cancelled = false;
    const base = makeHandle([
      { type: "stream_delta", id: "1", content_type: "text", content: "Done" },
      { type: "stream_done", id: "1" },
    ]);
    const handle: CopilotProxyRequestHandle = {
      ...base,
      cancel: () => {
        cancelled = true;
      },
    };

    for await (const _frame of createCopilotChatCompletionStream(handle, "glm-5.1")) {
      // consume to completion
    }

    expect(cancelled).toBe(false);
  });

  it("error: stream_error → throws RouteError", async () => {
    const handle = makeHandle([
      { type: "stream_error", id: "1", error: { code: "x", message: "boom", status: 500 }, partial: false },
    ]);
    await expect(async () => {
      for await (const _ of createCopilotChatCompletionStream(handle, "glm-5.1")) {
        // drain
      }
    }).rejects.toBeInstanceOf(RouteError);
  });
});

// ---------------------------------------------------------------------------
// collectCopilotCompletion
// ---------------------------------------------------------------------------

describe("collectCopilotCompletion", () => {
  it("happy-path: text deltas + stream_done usage → assembled response", async () => {
    const handle = makeHandle([
      { type: "stream_delta", id: "1", content_type: "text", content: "Hel" },
      { type: "stream_delta", id: "1", content_type: "text", content: "lo" },
      { type: "stream_done", id: "1", usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } },
    ]);

    const response = await collectCopilotCompletion(handle, "glm-5.1");
    expect(response.object).toBe("chat.completion");
    expect(response.model).toBe("glm-5.1");
    expect(response.choices[0]!.message.content).toBe("Hello");
    expect(response.choices[0]!.finish_reason).toBe("stop");
    expect(response.usage).toEqual({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
  });

  it("happy-path: tool-call deltas → finish_reason tool_calls sorted by index", async () => {
    const handle = makeHandle([
      { type: "stream_delta", id: "1", content_type: "tool_call", content: { index: 1, id: "call_b" } },
      { type: "stream_delta", id: "1", content_type: "tool_call", content: { index: 0, id: "call_a" } },
      { type: "stream_done", id: "1" },
    ]);

    const response = await collectCopilotCompletion(handle, "glm-5.1");
    expect(response.choices[0]!.finish_reason).toBe("tool_calls");
    const toolCalls = response.choices[0]!.message.tool_calls!;
    expect(toolCalls.map((t) => t.id)).toEqual(["call_a", "call_b"]);
  });

  it("error: stream_error → throws RouteError", async () => {
    const handle = makeHandle([
      { type: "stream_error", id: "1", error: { code: "x", message: "boom", status: 500 }, partial: false },
    ]);
    await expect(collectCopilotCompletion(handle, "glm-5.1")).rejects.toBeInstanceOf(RouteError);
  });

  it("error: handle closes without stream_done → cancels handle and throws RouteError 502", async () => {
    let cancelled = false;
    const base = makeHandle([
      { type: "stream_delta", id: "1", content_type: "text", content: "Hi" },
    ]);
    const handle: CopilotProxyRequestHandle = {
      ...base,
      cancel: () => {
        cancelled = true;
      },
    };
    await expect(collectCopilotCompletion(handle, "glm-5.1")).rejects.toBeInstanceOf(RouteError);
    expect(cancelled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// dispatchCopilotProxyRequest
// ---------------------------------------------------------------------------

describe("dispatchCopilotProxyRequest", () => {
  it("happy-path: registry.dispatchRequest returns a handle → returned", () => {
    const handle = makeHandle([{ type: "stream_done", id: "1" }]);
    const ctx = makeCtx({
      copilotProxyRegistry: {
        dispatchRequest: () => handle,
      } as never,
    });
    const request: ChatCompletionRequest = {
      model: "copilot-glm",
      messages: [{ role: "user", content: "Hi" }],
    };
    expect(dispatchCopilotProxyRequest(ctx, makeCopilotModel({ id: "copilot-glm" }), request)).toBe(handle);
  });

  it("error: registry absent → throws RouteError 503", () => {
    const ctx = makeCtx();
    const request: ChatCompletionRequest = {
      model: "copilot-glm",
      messages: [{ role: "user", content: "Hi" }],
    };
    expect(() =>
      dispatchCopilotProxyRequest(ctx, makeCopilotModel({ id: "copilot-glm" }), request),
    ).toThrow(RouteError);
  });

  it("error: dispatchRequest returns undefined → throws RouteError 503", () => {
    const ctx = makeCtx({
      copilotProxyRegistry: {
        dispatchRequest: () => undefined,
      } as never,
    });
    const request: ChatCompletionRequest = {
      model: "copilot-glm",
      messages: [{ role: "user", content: "Hi" }],
    };
    expect(() =>
      dispatchCopilotProxyRequest(ctx, makeCopilotModel({ id: "copilot-glm" }), request),
    ).toThrow(RouteError);
  });
});

// ---------------------------------------------------------------------------
// Allowed-prefix helpers
// ---------------------------------------------------------------------------

describe("isAllowedCopilotProxyModel", () => {
  it("truthy: model name starts with an allowed prefix", () => {
    const ctx = makeCtx({ allowedPrefixes: ["copilot-"] });
    expect(isAllowedCopilotProxyModel("copilot-glm", ctx)).toBe(true);
  });

  it("falsy: no prefix matches", () => {
    const ctx = makeCtx({ allowedPrefixes: ["copilot-"] });
    expect(isAllowedCopilotProxyModel("glm-5.1", ctx)).toBe(false);
  });
});

describe("getAllowedCopilotPrefixes", () => {
  it("ctx.allowedPrefixes wins when present", () => {
    const ctx = makeCtx({ allowedPrefixes: ["custom-"] });
    expect(getAllowedCopilotPrefixes(ctx)).toEqual(["custom-"]);
  });

  it("falls back to config.copilotProxy.allowedPrefixes", () => {
    const ctx = makeCtx({
      config: {
        ...makeCtx().config,
        copilotProxy: {
          enabled: true,
          requireTokenAuth: false,
          tokenTtlSeconds: 86_400,
          heartbeatIntervalMs: 30_000,
          heartbeatTimeoutMs: 10_000,
          maxInflightPerConnection: 4,
          allowedPrefixes: ["from-config-"],
          maxTokens: 4096,
        },
      },
    });
    expect(getAllowedCopilotPrefixes(ctx)).toEqual(["from-config-"]);
  });

  it("falls back to ['copilot-'] when nothing is configured", () => {
    const ctx = makeCtx();
    expect(getAllowedCopilotPrefixes(ctx)).toEqual(["copilot-"]);
  });
});

describe("getCopilotProxyModelOrThrow", () => {
  it("happy-path: allowed + registered → model", () => {
    const model = makeCopilotModel({ id: "copilot-glm" });
    const ctx = makeCtx({
      allowedPrefixes: ["copilot-"],
      copilotProxyRegistry: { findModel: () => model } as never,
    });
    expect(getCopilotProxyModelOrThrow(ctx, "copilot-glm")).toBe(model);
  });

  it("disallowed effective model → undefined", () => {
    const ctx = makeCtx({
      allowedPrefixes: ["copilot-"],
      copilotProxyRegistry: { findModel: () => undefined } as never,
    });
    expect(getCopilotProxyModelOrThrow(ctx, "glm-5.1")).toBeUndefined();
  });

  it("allowed but unregistered → throws RouteError 503", () => {
    const ctx = makeCtx({
      allowedPrefixes: ["copilot-"],
      copilotProxyRegistry: { findModel: () => undefined } as never,
    });
    expect(() => getCopilotProxyModelOrThrow(ctx, "copilot-missing")).toThrow(RouteError);
  });

  it("expands workspace alias to copilot model and enforces workspace allowedModels (403 before 503)", () => {
    const model = makeCopilotModel({ id: "copilot-glm" });
    const ctx = makeCtx({
      allowedPrefixes: ["copilot-"],
      copilotProxyRegistry: {
        findModel: (id: string) => (id === "copilot-glm" ? model : undefined),
      } as never,
    });

    expect(
      getCopilotProxyModelOrThrow(ctx, "ide-chat", {
        workspaceId: "ws-1",
        allowedModels: ["copilot-glm"],
        aliases: { "ide-chat": "copilot-glm" },
      }),
    ).toBe(model);

    expect(() =>
      getCopilotProxyModelOrThrow(ctx, "ide-chat", {
        workspaceId: "ws-1",
        allowedModels: ["other-model"],
        aliases: { "ide-chat": "copilot-glm" },
      }),
    ).toThrowError(
      expect.objectContaining({
        statusCode: 403,
        message: "Model `copilot-glm` is not allowed for this workspace.",
      }),
    );
  });
});
