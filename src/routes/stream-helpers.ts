/**
 * Stream helpers — the per-surface stream translators and the iterable/stream
 * adapters shared by the request pipeline and the surface strategies.
 *
 * Mechanically extracted verbatim from `responses.ts` and `request-pipeline.ts`
 * — no logic change. Each symbol is identical to its former inline version. The
 * helpers depend on the translator factories (one-way: `../translation/*` does
 * not import back here), on `createCopilotChatCompletionStream` from the
 * copilot-proxy adapter (one-way: the adapter does not import stream-helpers,
 * no cycle), and on `TranslationOptions` / `CopilotProxyRequestHandle`.
 */

import type { CopilotProxyRequestHandle } from "../copilot-proxy/registry.js";
import { createAnthropicMessageStreamTranslator } from "../translation/anthropic/stream.js";
import { createChatCompletionStreamTranslator } from "../translation/stream.js";
import { createCopilotChatCompletionStream } from "./copilot-proxy-adapter.js";
import type { TranslationOptions } from "./request-pipeline.js";

export function createReadableStreamFromAsyncIterable(
  iterable: AsyncIterable<string>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = iterable[Symbol.asyncIterator]();

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) {
        controller.close();
        return;
      }

      controller.enqueue(encoder.encode(value));
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

/**
 * Iterate a `ReadableStream<Uint8Array>` as an async generator. Shared by the
 * per-surface stream translators and the Chat Completions passthrough path;
 * exported so `responses.ts` surface strategies can reuse it.
 */
export async function* readableStreamToAsyncIterable(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }

      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

async function* translateCopilotResponseStream(
  handle: CopilotProxyRequestHandle,
  publicModel: string,
  options: TranslationOptions,
): AsyncGenerator<string> {
  const translator = createChatCompletionStreamTranslator(options);
  for await (const frame of createCopilotChatCompletionStream(handle, publicModel)) {
    for (const event of translator.push(frame)) {
      yield event;
    }
  }

  for (const event of translator.flush()) {
    yield event;
  }
}

async function* translateCopilotAnthropicStream(
  handle: CopilotProxyRequestHandle,
  publicModel: string,
): AsyncGenerator<string> {
  const translator = createAnthropicMessageStreamTranslator({ model: publicModel });
  for await (const frame of createCopilotChatCompletionStream(handle, publicModel)) {
    for (const event of translator.push(frame)) {
      yield event;
    }
  }

  for (const event of translator.flush()) {
    yield event;
  }
}

async function* translateStream(
  upstreamStream: ReadableStream<Uint8Array>,
  options: TranslationOptions,
): AsyncGenerator<string> {
  const translator = createChatCompletionStreamTranslator(options);

  for await (const chunk of readableStreamToAsyncIterable(upstreamStream)) {
    for (const frame of translator.push(chunk)) {
      yield frame;
    }

  }

  for (const frame of translator.flush()) {
    yield frame;
  }
}

async function* translateAnthropicStream(
  upstreamStream: ReadableStream<Uint8Array>,
  opts: TranslationOptions,
): AsyncGenerator<string> {
  const translator = createAnthropicMessageStreamTranslator(opts);

  for await (const chunk of readableStreamToAsyncIterable(upstreamStream)) {
    for (const frame of translator.push(chunk)) {
      yield frame;
    }
  }

  for (const frame of translator.flush()) {
    yield frame;
  }
}

/**
 * Drive a push/flush-style stream translator over an upstream
 * `ReadableStream<Uint8Array>` and yield its emitted SSE frames. Used by the
 * reverse stream translators (`createChatCompletionFromResponsesStreamTranslator`,
 * `createChatCompletionFromAnthropicStreamTranslator`) which share the same
 * `push(chunk): string[]` / `flush(): string[]` interface as the forward
 * translators.
 */
async function* translateWithStreamTranslator(
  upstreamStream: ReadableStream<Uint8Array>,
  translator: { push(chunk: string | Uint8Array): string[]; flush(): string[] },
): AsyncGenerator<string> {
  for await (const chunk of readableStreamToAsyncIterable(upstreamStream)) {
    for (const frame of translator.push(chunk)) {
      yield frame;
    }
  }

  for (const frame of translator.flush()) {
    yield frame;
  }
}

export {
  translateAnthropicStream,
  translateCopilotAnthropicStream,
  translateCopilotResponseStream,
  translateStream,
  translateWithStreamTranslator,
};
