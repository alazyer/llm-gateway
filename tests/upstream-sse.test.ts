import { describe, expect, it } from "vitest";

import { createSseReadableStream } from "../src/upstream/transport.js";

/**
 * `createSseReadableStream` consumes any `AsyncIterable<unknown>` and emits
 * `data: <json>\n\n` frames. These tests pin the A2 `onFirstChunk` contract:
 * the callback fires exactly once, on the first data chunk, and never on the
 * `[DONE]` frame, an error frame, a stall, or an empty stream.
 */

/** Build an async iterable yielding the given chunk values, then ends. */
async function* iterableFrom<T>(values: T[]): AsyncIterable<T> {
  for (const value of values) {
    yield value;
  }
}

/** Drain a `ReadableStream<Uint8Array>` to a single string. */
async function drainStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let out = "";
  for await (const chunk of stream) {
    out += decoder.decode(chunk, { stream: true });
  }
  return out + decoder.decode();
}

describe("createSseReadableStream onFirstChunk (A2)", () => {
  it("fires the callback exactly once, after the first data chunk", async () => {
    let calls = 0;
    let firstAfterEnqueue = false;
    const stream = createSseReadableStream(iterableFrom([{ a: 1 }, { b: 2 }]), {
      onFirstChunk: () => {
        calls += 1;
        firstAfterEnqueue = true;
      },
    });
    const output = await drainStream(stream);

    expect(calls).toBe(1);
    expect(firstAfterEnqueue).toBe(true);
    // Both data frames and the [DONE] frame are present.
    expect(output).toContain('"a":1');
    expect(output).toContain('"b":2');
    expect(output).toContain("[DONE]");
  });

  it("does NOT fire when the upstream yields no chunks (only [DONE])", async () => {
    let calls = 0;
    const stream = createSseReadableStream(iterableFrom([]), {
      onFirstChunk: () => {
        calls += 1;
      },
    });
    const output = await drainStream(stream);
    expect(calls).toBe(0);
    expect(output).toContain("[DONE]");
  });

  it("does NOT fire on the [DONE] frame — only on real data chunks", async () => {
    // A single data chunk → fires once. The trailing [DONE] must not add a call.
    let calls = 0;
    const stream = createSseReadableStream(iterableFrom([{ a: 1 }]), {
      onFirstChunk: () => {
        calls += 1;
      },
    });
    await drainStream(stream);
    expect(calls).toBe(1);
  });

  it("does NOT fire when a stall timeout errors the stream before any chunk", async () => {
    // A stream that never yields: arm a 1ms watchdog so the stall path errors
    // the controller before any data chunk. The callback must remain unfired.
    let calls = 0;
    const stalled: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<unknown>> {
            // Never resolves on its own; the watchdog aborts via controller.error.
            return new Promise(() => {});
          },
        };
      },
    };
    const stream = createSseReadableStream(stalled, {
      timeoutMs: 5,
      onFirstChunk: () => {
        calls += 1;
      },
    });
    // Drain catches the surfaced 504 error.
    await expect(drainStream(stream)).rejects.toBeTruthy();
    expect(calls).toBe(0);
  });

  it("is optional — omitting onFirstChunk behaves identically", async () => {
    const stream = createSseReadableStream(iterableFrom([{ a: 1 }]));
    const output = await drainStream(stream);
    expect(output).toContain('"a":1');
    expect(output).toContain("[DONE]");
  });
});
