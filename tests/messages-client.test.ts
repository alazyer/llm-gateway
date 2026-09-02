import { describe, expect, it, vi } from "vitest";

import { MessagesClient, type AnthropicApiResponse } from "../src/upstream/messages-client.js";
import { UpstreamHttpError, UpstreamTimeoutError } from "../src/upstream/transport.js";
import type { AnthropicMessagesRequest } from "../src/contracts.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const defaultRequest: AnthropicMessagesRequest = {
  model: "claude-opus-5",
  max_tokens: 1024,
  messages: [{ role: "user", content: "hello" }],
};

// A minimal successful Anthropic Messages non-stream response. The body is
// forwarded as-is on the passthrough path, so its exact shape only needs to be
// parseable by the Anthropic SDK.
const successResponseBody = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-opus-5",
  content: [{ type: "text", text: "Hi there!" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 2 },
};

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

/** Anthropic SSE stream: `event: <type>\ndata: <json>\n\n` frames. */
function createAnthropicSseStream(events: Array<{ event: string; data: unknown }>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const { event, data } of events) {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      }
      controller.close();
    },
  });
}

/** Creates a client with mock fetch and the given constructor options. */
function createClient(
  fetchFn: ReturnType<typeof vi.fn>,
  opts?: { timeoutMs?: number; maxRetries?: number },
) {
  return new MessagesClient({
    baseUrl: "https://provider.example",
    apiKey: "test-key",
    fetchFn: fetchFn as unknown as typeof fetch,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    timeoutMs: opts?.timeoutMs,
    maxRetries: opts?.maxRetries,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("MessagesClient", () => {
  describe("createCompletion (non-stream)", () => {
    it("returns the upstream Anthropic Messages response as-is", async () => {
      const mockFetch = vi.fn(async () => jsonOk(successResponseBody));
      const client = createClient(mockFetch, { timeoutMs: 30000, maxRetries: 0 });

      const result = (await client.createCompletion(defaultRequest, "req-1")) as AnthropicApiResponse;
      expect(result.id).toBe("msg_1");
      expect(result.model).toBe("claude-opus-5");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("injects the X-Request-ID header on the upstream call", async () => {
      const mockFetch = vi.fn(async () => jsonOk(successResponseBody));
      const client = createClient(mockFetch, { timeoutMs: 30000, maxRetries: 0 });

      await client.createCompletion(defaultRequest, "req-with-id");

      const init = mockFetch.mock.calls[0]![1] as RequestInit;
      // The Anthropic SDK forwards per-call headers as a `Headers` instance.
      const headers = init.headers as Headers;
      expect(headers.get("X-Request-ID")).toBe("req-with-id");
    });

    it("maps an upstream HTTP error to UpstreamHttpError with the upstream status", async () => {
      const mockFetch = vi.fn(async () =>
        jsonError(500, { error: { message: "internal" } }),
      );
      const client = createClient(mockFetch, { timeoutMs: 30000, maxRetries: 0 });

      await expect(
        client.createCompletion(defaultRequest, "req-err"),
      ).rejects.toThrow(UpstreamHttpError);

      try {
        await client.createCompletion(defaultRequest, "req-err-2");
      } catch (error) {
        expect(error).toBeInstanceOf(UpstreamHttpError);
        expect((error as UpstreamHttpError).statusCode).toBe(500);
      }
    });

    it("maps a per-call timeout to UpstreamTimeoutError (504)", async () => {
      // Instance timeout is 60s; per-request is 100ms. Simulate a fetch that
      // blocks until the signal aborts, then throws AbortError — the Anthropic
      // SDK surfaces this as APIConnectionTimeoutError.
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

      const client = createClient(slowFetch, { timeoutMs: 60000 });
      await expect(
        client.createCompletion(defaultRequest, "req-timeout", { timeoutMs: 100 }),
      ).rejects.toThrow(UpstreamTimeoutError);

      // The timeout surfaces as 504.
      try {
        await client.createCompletion(defaultRequest, "req-timeout-2", { timeoutMs: 100 });
      } catch (error) {
        expect((error as UpstreamHttpError).statusCode).toBe(504);
      }
      expect(slowFetch).toHaveBeenCalled();
    });
  });

  describe("createCompletionStream (stream)", () => {
    it("returns a ReadableStream of SSE frames from the upstream Anthropic stream", async () => {
      const mockFetch = vi.fn(async () =>
        new Response(
          createAnthropicSseStream([
            { event: "message_start", data: { type: "message_start", message: { id: "msg_1" } } },
            { event: "content_block_delta", data: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } } },
            { event: "message_stop", data: { type: "message_stop" } },
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      );
      const client = createClient(mockFetch, { timeoutMs: 30000, maxRetries: 0 });

      const stream = await client.createCompletionStream(defaultRequest, "req-stream");
      expect(stream).toBeInstanceOf(ReadableStream);

      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let collected = "";
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        collected += decoder.decode(value, { stream: true });
      }
      expect(collected).toContain("message_start");
      expect(collected).toContain("content_block_delta");
      expect(collected).toContain("[DONE]");
    });

    it("maps a streaming HTTP error to UpstreamHttpError", async () => {
      const mockFetch = vi.fn(async () =>
        jsonError(503, { error: { message: "unavailable" } }),
      );
      const client = createClient(mockFetch, { timeoutMs: 30000, maxRetries: 0 });

      await expect(
        client.createCompletionStream(defaultRequest, "req-stream-err"),
      ).rejects.toThrow(UpstreamHttpError);
    });

    it("maps a streaming per-call timeout to UpstreamTimeoutError (504)", async () => {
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

      const client = createClient(slowFetch, { timeoutMs: 60000 });
      await expect(
        client.createCompletionStream(defaultRequest, "req-stream-timeout", { timeoutMs: 100 }),
      ).rejects.toThrow(UpstreamTimeoutError);
      expect(slowFetch).toHaveBeenCalled();
    });
  });
});
