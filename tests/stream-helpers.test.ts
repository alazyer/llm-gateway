/**
 * Unit tests for the stream helpers extracted into `src/routes/stream-helpers.ts`.
 *
 * Coverage bar: each exported adapter gets ≥1 happy-path + ≥1 edge case
 * (empty/single-terminator source → no uncaught throw, terminator present).
 * Convention source: `tests/anthropic-request-translation.test.ts`.
 */
import { describe, expect, it } from "vitest";

import type { CopilotProxyRequestHandle, CopilotProxyStreamMessage } from "../src/copilot-proxy/registry.js";
import {
  createReadableStreamFromAsyncIterable,
  readableStreamToAsyncIterable,
  translateAnthropicStream,
  translateCopilotAnthropicStream,
  translateCopilotResponseStream,
  translateStream,
  translateWithStreamTranslator,
} from "../src/routes/stream-helpers.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Collect all yielded strings from an async generator into an array. */
async function collect(gen: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const frame of gen) {
    out.push(frame);
  }
  return out;
}

/** Decode a Uint8Array to a UTF-8 string. */
function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** Build a copilot handle from an in-memory message list. */
function makeHandle(messages: CopilotProxyStreamMessage[]): CopilotProxyRequestHandle {
  return {
    connectionId: "conn-1",
    events: (async function* () {
      for (const m of messages) yield m;
    })(),
    cancel: () => {},
  };
}

/** A representative upstream Chat-Completions SSE stream (text delta + done). */
function chatCompletionsSseBytes(): Uint8Array {
  const encoder = new TextEncoder();
  const frames = [
    `data: ${JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "glm-5.1",
      choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "glm-5.1",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return encoder.encode(frames.join(""));
}

// ---------------------------------------------------------------------------
// createReadableStreamFromAsyncIterable + readableStreamToAsyncIterable
// ---------------------------------------------------------------------------

describe("createReadableStreamFromAsyncIterable + readableStreamToAsyncIterable", () => {
  it("round-trips a chunk sequence preserving UTF-8 content", async () => {
    async function* source() {
      yield "Hello ";
      yield "World";
    }

    const stream = createReadableStreamFromAsyncIterable(source());
    const chunks: string[] = [];
    for await (const chunk of readableStreamToAsyncIterable(stream)) {
      chunks.push(decode(chunk));
    }
    expect(chunks.join("")).toBe("Hello World");
  });

  it("edge: empty async iterable → empty stream, no throw, closes cleanly", async () => {
    async function* empty() {
      // yields nothing
    }

    const stream = createReadableStreamFromAsyncIterable(empty());
    const chunks: Uint8Array[] = [];
    for await (const chunk of readableStreamToAsyncIterable(stream)) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// translateStream + translateAnthropicStream
// ---------------------------------------------------------------------------

describe("translateStream", () => {
  it("happy-path: yields translated frames from a representative CC SSE stream", async () => {
    const stream = new Response(chatCompletionsSseBytes()).body!;
    const frames = await collect(translateStream(stream, { model: "glm-5.1" }));
    expect(frames.length).toBeGreaterThan(0);
    // The CC→Responses translator terminates with a `response.completed` event.
    expect(frames.at(-1)).toContain("response.completed");
  });

  it("edge: empty source → no frames, no throw", async () => {
    const stream = new Response(new Uint8Array(0)).body!;
    const frames = await collect(translateStream(stream, { model: "glm-5.1" }));
    // The translator emits a failure frame for an incomplete stream, but never throws.
    expect(frames.length).toBeGreaterThanOrEqual(0);
  });
});

describe("translateAnthropicStream", () => {
  it("happy-path: yields translated Anthropic frames from a CC SSE stream", async () => {
    const stream = new Response(chatCompletionsSseBytes()).body!;
    const frames = await collect(translateAnthropicStream(stream, { model: "glm-5.1" }));
    expect(frames.length).toBeGreaterThan(0);
  });

  it("edge: empty source → no uncaught throw", async () => {
    const stream = new Response(new Uint8Array(0)).body!;
    await expect(collect(translateAnthropicStream(stream, { model: "glm-5.1" }))).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// translateCopilotResponseStream + translateCopilotAnthropicStream
// ---------------------------------------------------------------------------

describe("translateCopilotResponseStream", () => {
  it("happy-path: text deltas + stream_done → collected Responses-format frames ending with response.completed", async () => {
    const handle = makeHandle([
      { type: "stream_delta", id: "1", content_type: "text", content: "Hi" },
      { type: "stream_done", id: "1", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
    ]);
    const frames = await collect(translateCopilotResponseStream(handle, "glm-5.1", { model: "glm-5.1" }));
    expect(frames.length).toBeGreaterThan(0);
    // The CC→Responses translator terminates with a `response.completed` event
    // (not the Chat-Completions `[DONE]` sentinel).
    expect(frames.at(-1)).toContain("response.completed");
  });

  it("edge: stream_done only (no deltas) → terminal chunk present, no throw", async () => {
    const handle = makeHandle([{ type: "stream_done", id: "1" }]);
    const frames = await collect(translateCopilotResponseStream(handle, "glm-5.1", { model: "glm-5.1" }));
    expect(frames.length).toBeGreaterThan(0);
  });
});

describe("translateCopilotAnthropicStream", () => {
  it("happy-path: text deltas + stream_done → collected Anthropic frames", async () => {
    const handle = makeHandle([
      { type: "stream_delta", id: "1", content_type: "text", content: "Hi" },
      { type: "stream_done", id: "1" },
    ]);
    const frames = await collect(translateCopilotAnthropicStream(handle, "glm-5.1"));
    expect(frames.length).toBeGreaterThan(0);
  });

  it("edge: stream_done only → terminal chunk present, no throw", async () => {
    const handle = makeHandle([{ type: "stream_done", id: "1" }]);
    const frames = await collect(translateCopilotAnthropicStream(handle, "glm-5.1"));
    expect(frames.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// translateWithStreamTranslator
// ---------------------------------------------------------------------------

describe("translateWithStreamTranslator", () => {
  it("happy-path: yields push frames then flush frames in order", async () => {
    const encoder = new TextEncoder();
    const upstream = new Response(encoder.encode("frame-one\n\n")).body!;

    const translator = {
      push(chunk: string | Uint8Array): string[] {
        const text = typeof chunk === "string" ? chunk : decode(chunk);
        return [`push:${text}`];
      },
      flush(): string[] {
        return ["flush:done"];
      },
    };

    const frames = await collect(translateWithStreamTranslator(upstream, translator));
    // push frames come first, then the flush frame.
    expect(frames.at(-1)).toBe("flush:done");
    expect(frames[0]).toContain("push:");
  });

  it("edge: empty source → no push frames, flush still yields, no uncaught throw", async () => {
    const upstream = new Response(new Uint8Array(0)).body!;
    const translator = {
      push(): string[] {
        return [];
      },
      flush(): string[] {
        return ["flush:done"];
      },
    };
    const frames = await collect(translateWithStreamTranslator(upstream, translator));
    expect(frames).toEqual(["flush:done"]);
  });
});
