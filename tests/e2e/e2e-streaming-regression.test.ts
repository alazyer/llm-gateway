/**
 * Streaming e2e variant.
 *
 * REQ-STREAM-VARIANT: the same 3 surfaces × 2 prompts matrix, but with
 * `stream: true`. Each test POSTs over real HTTP, reads the `text/event-stream`
 * body to completion via the streaming reader, and asserts:
 *   - the stream emitted at least one content delta, and
 *   - the surface's terminal event arrived, and
 *   - the underlying readable closed cleanly (no hang, no error frame).
 *
 * The "clean close" assertion guards the `request.raw` close-timing
 * regression class: a `Readable.from(translateStream(...))` that does not end
 * its generator on upstream completion would hang the reader past the test
 * timeout. Consuming the body to `done` is the proof it closed cleanly.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bootE2eApp, teardownApp, type E2eApp } from "./harness.js";
import { E2E_PROMPTS } from "./stub-upstream.js";

/**
 * Read an SSE response body to completion, returning the raw decoded text.
 * Throws if the reader errors. Resolving at all is the "clean close" signal.
 */
async function readStreamToCompletion(response: Response): Promise<string> {
  expect(response.headers.get("content-type")).toContain("text/event-stream");

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Streaming response had no readable body.");
  }

  const decoder = new TextDecoder();
  let acc = "";
  // Loop until the reader signals done. A stream that never closes hangs here
  // and fails the test on timeout — that is the close-timing regression signal.
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    acc += decoder.decode(value, { stream: true });
  }
  acc += decoder.decode();
  return acc;
}

const STREAM_SURFACES = [
  {
    name: "/v1/responses",
    path: "/v1/responses",
    buildBody: (prompt: string) => ({
      model: "glm-5.1",
      input: prompt,
      stream: true,
    }),
    /** responses stream terminates with the `response.completed` named event. */
    assertTerminated: (body: string) => {
      expect(body).toContain("event: response.completed");
    },
    /** A content delta event for the responses surface. */
    assertDelta: (body: string) => {
      expect(body).toContain("event: response.output_text.delta");
    },
  },
  {
    name: "/v1/chat/completions",
    path: "/v1/chat/completions",
    buildBody: (prompt: string) => ({
      model: "glm-5.1",
      stream: true,
      messages: [{ role: "user", content: prompt }],
    }),
    /** chat/completions stream is SSE data frames ending in `[DONE]`. */
    assertTerminated: (body: string) => {
      expect(body).toContain("data: [DONE]");
    },
    /** At least one content delta chunk. */
    assertDelta: (body: string) => {
      expect(body).toContain('"delta"');
      expect(body).toContain('"content"');
    },
  },
  {
    name: "/v1/messages",
    path: "/v1/messages",
    headers: { "anthropic-version": "2023-06-01" },
    buildBody: (prompt: string) => ({
      model: "glm-5.1",
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content: prompt }],
    }),
    /** Anthropic surface emits `message_stop` as its terminal event. */
    assertTerminated: (body: string) => {
      expect(body).toContain("event: message_stop");
    },
    /** A content block delta event for the Anthropic surface. */
    assertDelta: (body: string) => {
      expect(body).toContain("event: content_block_delta");
    },
  },
] as const;

describe("e2e — streaming surfaces (real HTTP, clean close)", () => {
  let handle: E2eApp;

  beforeAll(async () => {
    handle = await bootE2eApp();
  });

  afterAll(async () => {
    await teardownApp(handle);
  });

  for (const surface of STREAM_SURFACES) {
    for (const prompt of E2E_PROMPTS) {
      it(`${surface.name} stream → deltas + terminal event + clean close for prompt "${prompt}"`, async () => {
        const response = await fetch(`${handle.baseUrl}${surface.path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...("headers" in surface ? surface.headers : {}),
          },
          body: JSON.stringify(surface.buildBody(prompt)),
        });

        expect(response.status).toBe(200);

        // Consuming to completion is itself the clean-close assertion.
        const body = await readStreamToCompletion(response);
        expect(body.length).toBeGreaterThan(0);

        surface.assertDelta(body);
        surface.assertTerminated(body);
      });
    }
  }
});
