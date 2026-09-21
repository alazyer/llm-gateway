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
import type { ChatCompletionUsage } from "../contracts.js";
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

/**
 * Drive a push/flush-style stream translator over a chunk source and yield its
 * emitted SSE frames. The shared loop every stream translator previously
 * inlined: `for await (chunk of source) { for (frame of translator.push(chunk))
 * yield frame; } for (frame of translator.flush()) yield frame;`. The source is
 * any `AsyncIterable<string | Uint8Array>` (an upstream `ReadableStream` via
 * {@link readableStreamToAsyncIterable}, or the synthesized copilot chat-completion
 * chunk stream). The translator is any `push(chunk): string[]` / `flush(): string[]`
 * — the forward translators (`createChatCompletionStreamTranslator`,
 * `createAnthropicMessageStreamTranslator`) and the reverse translators
 * (`createChatCompletionFromResponsesStreamTranslator`,
 * `createChatCompletionFromAnthropicStreamTranslator`) all share that interface.
 */
async function* driveStreamTranslator(
  source: AsyncIterable<string | Uint8Array>,
  translator: { push(chunk: string | Uint8Array): string[]; flush(): string[]; getUsage?(): ChatCompletionUsage | undefined },
  onUsage?: (usage: ChatCompletionUsage) => void,
): AsyncGenerator<string> {
  for await (const chunk of source) {
    for (const frame of translator.push(chunk)) {
      yield frame;
    }
  }

  for (const frame of translator.flush()) {
    yield frame;
  }

  if (onUsage) {
    const usage = translator.getUsage?.();
    if (usage) { onUsage(usage); }
  }
}

async function* translateCopilotResponseStream(
  handle: CopilotProxyRequestHandle,
  publicModel: string,
  options: TranslationOptions,
  onUsage?: (usage: ChatCompletionUsage) => void,
): AsyncGenerator<string> {
  yield* driveStreamTranslator(
    createCopilotChatCompletionStream(handle, publicModel),
    createChatCompletionStreamTranslator(options),
    onUsage,
  );
}

async function* translateCopilotAnthropicStream(
  handle: CopilotProxyRequestHandle,
  publicModel: string,
  onUsage?: (usage: ChatCompletionUsage) => void,
): AsyncGenerator<string> {
  yield* driveStreamTranslator(
    createCopilotChatCompletionStream(handle, publicModel),
    createAnthropicMessageStreamTranslator({ model: publicModel }),
    onUsage,
  );
}

async function* translateStream(
  upstreamStream: ReadableStream<Uint8Array>,
  options: TranslationOptions,
  onUsage?: (usage: ChatCompletionUsage) => void,
): AsyncGenerator<string> {
  yield* driveStreamTranslator(
    readableStreamToAsyncIterable(upstreamStream),
    createChatCompletionStreamTranslator(options),
    onUsage,
  );
}

async function* translateAnthropicStream(
  upstreamStream: ReadableStream<Uint8Array>,
  opts: TranslationOptions,
  onUsage?: (usage: ChatCompletionUsage) => void,
): AsyncGenerator<string> {
  yield* driveStreamTranslator(
    readableStreamToAsyncIterable(upstreamStream),
    createAnthropicMessageStreamTranslator(opts),
    onUsage,
  );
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
  translator: { push(chunk: string | Uint8Array): string[]; flush(): string[]; getUsage?(): ChatCompletionUsage | undefined },
  onUsage?: (usage: ChatCompletionUsage) => void,
): AsyncGenerator<string> {
  yield* driveStreamTranslator(readableStreamToAsyncIterable(upstreamStream), translator, onUsage);
}

export {
  // O2 — `driveStreamTranslator` is exported so the cross-family stream adapter
  // (`src/translation/cross-family.ts`) can drive leg 2 (CC → client surface)
  // through it without re-implementing the push/flush/getUsage loop. The
  // cross-family adapter drives leg 1 (upstream-native → CC) inline and feeds
  // leg 2's push directly (design D7, Shape A); leg 2's `getUsage` is the
  // single `onUsage` source.
  driveStreamTranslator,
  translateAnthropicStream,
  translateCopilotAnthropicStream,
  translateCopilotResponseStream,
  translateStream,
  translateWithStreamTranslator,
};
