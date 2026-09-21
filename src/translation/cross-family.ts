/**
 * Cross-family native translators — the four cross-family pairs that compose
 * the existing CC↔Responses and CC↔Anthropic translators through Chat
 * Completions as an internal intermediate (design D1). No new wire-format
 * mapping is authored here; each adapter is a pure composition of two existing
 * one-way translators.
 *
 * The two directions:
 *
 * - **Direction A — Responses-client → Anthropic-native-upstream** (upstream =
 *   `MessagesClient`). The inbound Responses request becomes an Anthropic
 *   Messages request (Responses→CC→Anthropic); the upstream Anthropic
 *   response/stream becomes a Responses response/stream
 *   (Anthropic→CC→Responses).
 *
 * - **Direction B — Anthropic-client → Responses-native-upstream** (upstream =
 *   `ResponsesClient`). The inbound Anthropic Messages request becomes a
 *   Responses request (Anthropic→CC→Responses); the upstream Responses
 *   response/stream becomes an Anthropic Messages response/stream
 *   (Responses→CC→Anthropic).
 *
 * One `TranslationOptions` threads to both legs of every adapter (design D5);
 * the Anthropic-side option types are structural subsets of
 * `TranslationOptions`, so no option-splitting logic is needed.
 *
 * The stream adapters use **Shape A** (design D7): leg 1 (upstream-native → CC)
 * is driven inline — its `push`/`flush` feed leg 2 directly, NOT via
 * `driveStreamTranslator` — and leg 2 (CC → client surface) is driven through
 * `driveStreamTranslator` with the pipeline's single `onUsage`. Leg 1's
 * `getUsage` is never queried; leg 2's `getUsage` is the single source, so
 * `onUsage` fires exactly once. Usage is lossless: leg 1 emits the terminal CC
 * chunk carrying the upstream-native usage, which leg 2's `push` reads into
 * `this.usage` before its own `flush()`/`getUsage()` runs.
 */

import type {
  AnthropicMessageResponse,
  ChatCompletionUsage,
} from "../contracts.js";
import type { UpstreamSurface } from "../config.js";
import type { TranslationOptions } from "../routes/request-pipeline.js";
import { driveStreamTranslator, readableStreamToAsyncIterable } from "../routes/stream-helpers.js";
import {
  buildAnthropicRequestFromChatCompletion,
  buildChatCompletionRequestFromAnthropic,
} from "./anthropic/request.js";
import {
  translateAnthropicResponseToChatCompletion,
  translateChatCompletionResponseToAnthropic,
} from "./anthropic/response.js";
import {
  createAnthropicMessageStreamTranslator,
  createChatCompletionFromAnthropicStreamTranslator,
} from "./anthropic/stream.js";
import {
  buildChatCompletionRequest,
  buildResponsesRequestFromChatCompletion,
} from "./request.js";
import {
  translateChatCompletionResponse,
  translateResponsesResponseToChatCompletion,
  type ResponsesStyleResponse,
} from "./response.js";
import {
  createChatCompletionFromResponsesStreamTranslator,
  createChatCompletionStreamTranslator,
} from "./stream.js";

// ---------------------------------------------------------------------------
// Direction A — Responses-client → Anthropic-native-upstream.
// Responses request → CC → Anthropic request (request leg);
// Anthropic response → CC → Responses response (response/stream legs).
// ---------------------------------------------------------------------------

/**
 * Compose a Responses-client request into an Anthropic Messages request by
 * passing it through Chat Completions as an internal intermediate
 * (Responses→CC→Anthropic). The surface strategy's `requestToCanonical` wraps
 * this composition in its single two-leg error `try/catch` (design D4); this
 * function is the pure composition and throws whatever the legs throw.
 *
 * @param parsed     the parsed Responses request
 * @param opts       `{ targetUpstreamSurface, log }` threaded to leg 1
 *                   (`buildChatCompletionRequest`); leg 2
 *                   (`buildAnthropicRequestFromChatCompletion`) takes only
 *                   `{ model }` from the CC request it receives
 */
export function buildAnthropicRequestFromResponses(
  parsed: Parameters<typeof buildChatCompletionRequest>[0],
  opts: {
    targetUpstreamSurface: UpstreamSurface;
    log?: Parameters<typeof buildChatCompletionRequest>[1] extends infer O
      ? O extends { log?: infer L }
        ? L
        : never
      : never;
  },
): ReturnType<typeof buildAnthropicRequestFromChatCompletion> {
  // Leg 1: Responses request → Chat Completions request.
  const ccRequest = buildChatCompletionRequest(parsed, {
    targetUpstreamSurface: opts.targetUpstreamSurface,
    ...(opts.log !== undefined ? { log: opts.log } : {}),
  });
  // Leg 2: Chat Completions request → Anthropic Messages request.
  return buildAnthropicRequestFromChatCompletion(ccRequest);
}

/**
 * Compose an Anthropic Messages response into a Responses response by passing
 * it through Chat Completions (Anthropic→CC→Responses). The same `opts` thread
 * to both legs (design D5): leg 2 reads `{ temperature?, top_p?, model?,
 * tool_choice? }`; leg 1 reads only `{ model? }`.
 */
export function translateAnthropicResponseToResponses(
  upstream: AnthropicMessageResponse,
  opts: TranslationOptions,
): ResponsesStyleResponse {
  // Leg 1: Anthropic response → Chat Completions response.
  const ccResponse = translateAnthropicResponseToChatCompletion(upstream, opts);
  // Leg 2: Chat Completions response → Responses response.
  return translateChatCompletionResponse(ccResponse, opts);
}

/**
 * Compose an Anthropic Messages SSE stream into a Responses SSE stream
 * (Anthropic→CC→Responses) per design D7 Shape A. Leg 1
 * (Anthropic→CC) is driven inline — its `push`/`flush` feed leg 2 directly —
 * and leg 2 (CC→Responses) is driven through `driveStreamTranslator` with the
 * single `onUsage` sourced from leg 2's `getUsage`. `onUsage` fires exactly
 * once.
 */
export async function* streamAnthropicToResponses(
  upstream: ReadableStream<Uint8Array>,
  opts: TranslationOptions,
  onUsage?: (usage: ChatCompletionUsage) => void,
): AsyncGenerator<string> {
  const leg1 = createChatCompletionFromAnthropicStreamTranslator(opts); // Anthropic→CC
  const leg2 = createChatCompletionStreamTranslator(opts);              // CC→Responses

  // Drive leg 1 INLINE: its `push`/`flush` emit CC SSE frames that ARE leg 2's
  // input. `driveStreamTranslator` then drives leg 2 over those CC frames — it
  // calls `leg2.push(ccFrame)` for each and `leg2.flush()` at the end. Leg 1's
  // `getUsage` is never queried; leg 2's `getUsage` is the single `onUsage`
  // source (D7 / Shape A), so `onUsage` fires exactly once.
  const leg2Source = (async function* () {
    const leg1Source = readableStreamToAsyncIterable(upstream);
    for await (const chunk of leg1Source) {
      for (const ccFrame of leg1.push(chunk)) {
        yield ccFrame;
      }
    }
    for (const ccFrame of leg1.flush()) {
      yield ccFrame;
    }
  })();

  // Drive leg 2 through driveStreamTranslator — single onUsage from leg2.getUsage().
  yield* driveStreamTranslator(leg2Source, leg2, onUsage);
}

// ---------------------------------------------------------------------------
// Direction B — Anthropic-client → Responses-native-upstream.
// Anthropic request → CC → Responses request (request leg);
// Responses response → CC → Anthropic response (response/stream legs).
// ---------------------------------------------------------------------------

/**
 * Compose an Anthropic-client request into a Responses request by passing it
 * through Chat Completions (Anthropic→CC→Responses). The surface strategy's
 * `requestToCanonical` wraps this composition in its single two-leg error
 * `try/catch` (design D4); this function is the pure composition.
 *
 * @param parsed the parsed Anthropic Messages request
 */
export function buildResponsesRequestFromAnthropic(
  parsed: Parameters<typeof buildChatCompletionRequestFromAnthropic>[0],
): ReturnType<typeof buildResponsesRequestFromChatCompletion> {
  // Leg 1: Anthropic request → Chat Completions request.
  const ccRequest = buildChatCompletionRequestFromAnthropic(parsed);
  // Leg 2: Chat Completions request → Responses request.
  return buildResponsesRequestFromChatCompletion(ccRequest);
}

/**
 * Compose a Responses response into an Anthropic Messages response by passing
 * it through Chat Completions (Responses→CC→Anthropic). The same `opts` thread
 * to both legs (design D5); leg 1 reads `{ model? }`, leg 2 reads `{ model? }`.
 */
export function translateResponsesResponseToAnthropic(
  upstream: ResponsesStyleResponse,
  opts: TranslationOptions,
): AnthropicMessageResponse {
  // Leg 1: Responses response → Chat Completions response.
  const ccResponse = translateResponsesResponseToChatCompletion(upstream, opts);
  // Leg 2: Chat Completions response → Anthropic Messages response.
  return translateChatCompletionResponseToAnthropic(ccResponse, opts);
}

/**
 * Compose a Responses SSE stream into an Anthropic Messages SSE stream
 * (Responses→CC→Anthropic) per design D7 Shape A. Leg 1 (Responses→CC) is
 * driven inline; leg 2 (CC→Anthropic) is driven through
 * `driveStreamTranslator` with the single `onUsage` sourced from leg 2's
 * `getUsage`. `onUsage` fires exactly once.
 */
export async function* streamResponsesToAnthropic(
  upstream: ReadableStream<Uint8Array>,
  opts: TranslationOptions,
  onUsage?: (usage: ChatCompletionUsage) => void,
): AsyncGenerator<string> {
  const leg1 = createChatCompletionFromResponsesStreamTranslator(opts); // Responses→CC
  const leg2 = createAnthropicMessageStreamTranslator(opts);            // CC→Anthropic

  // Drive leg 1 INLINE: its `push`/`flush` emit CC SSE frames that ARE leg 2's
  // input. `driveStreamTranslator` then drives leg 2 over those CC frames — it
  // calls `leg2.push(ccFrame)` for each and `leg2.flush()` at the end. Leg 1's
  // `getUsage` is never queried; leg 2's `getUsage` is the single `onUsage`
  // source (D7 / Shape A), so `onUsage` fires exactly once.
  const leg2Source = (async function* () {
    const leg1Source = readableStreamToAsyncIterable(upstream);
    for await (const chunk of leg1Source) {
      for (const ccFrame of leg1.push(chunk)) {
        yield ccFrame;
      }
    }
    for (const ccFrame of leg1.flush()) {
      yield ccFrame;
    }
  })();

  // Drive leg 2 through driveStreamTranslator — single onUsage from leg2.getUsage().
  yield* driveStreamTranslator(leg2Source, leg2, onUsage);
}
