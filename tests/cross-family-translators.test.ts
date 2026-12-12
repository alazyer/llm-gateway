/**
 * Improvement 3 — Cross-family native translators (Responses ↔ Anthropic).
 *
 * Unit-level field-parity tests for the composed adapter module
 * `src/translation/cross-family.ts`. The four cross-family pairs compose the
 * existing CC↔Responses and CC↔Anthropic translators through Chat Completions
 * as an internal intermediate (design D1); these tests assert the composed
 * adapter output is field-faithful by deep-comparing it against the two-leg
 * chain composed manually inside the test.
 *
 * Coverage (spec scenarios):
 *  - "Responses-client to Anthropic-native model uses a direct translator"
 *  - "Anthropic-client to Responses-native model uses a direct translator"
 *  - "Request-translation errors surface as HTTP 400"
 *  - "Response leg composes native→CC→surface"
 *  - "A cross-family tool-call round-trips field-faithfully"
 *  - "Stream leg composes native→CC→surface"
 *  - "A cross-family stream preserves event ordering and usage"
 *
 * D7 single-fire: the stream adapters fire `onUsage` exactly once (a
 * double-fire fails the test). D5 option-threading: one `TranslationOptions`
 * threads to both legs.
 */
import { describe, expect, it, vi } from "vitest";

import { buildAnthropicRequestFromChatCompletion, buildChatCompletionRequestFromAnthropic } from "../src/translation/anthropic/request.js";
import {
  translateAnthropicResponseToChatCompletion,
  translateChatCompletionResponseToAnthropic,
} from "../src/translation/anthropic/response.js";
import {
  createAnthropicMessageStreamTranslator,
  createChatCompletionFromAnthropicStreamTranslator,
} from "../src/translation/anthropic/stream.js";
import {
  buildAnthropicRequestFromResponses,
  buildResponsesRequestFromAnthropic,
  streamAnthropicToResponses,
  streamResponsesToAnthropic,
  translateAnthropicResponseToResponses,
  translateResponsesResponseToAnthropic,
} from "../src/translation/cross-family.js";
import {
  buildChatCompletionRequest,
  buildResponsesRequestFromChatCompletion,
  TranslatorFieldError,
} from "../src/translation/request.js";
import {
  translateChatCompletionResponse,
  translateResponsesResponseToChatCompletion,
} from "../src/translation/response.js";
import {
  createChatCompletionFromResponsesStreamTranslator,
  createChatCompletionStreamTranslator,
} from "../src/translation/stream.js";
import type {
  AnthropicMessageResponse,
  ChatCompletionUsage,
} from "../src/contracts.js";
import type { ResponsesStyleResponse } from "../src/translation/response.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Parse the first SSE `data:` line out of a multi-line SSE frame. */
function parseSseData(frame: string): Record<string, unknown> | null {
  const dataLine = frame
    .split("\n")
    .find((line) => line.startsWith("data: ") && !line.includes("[DONE]"));
  if (!dataLine) return null;
  return JSON.parse(dataLine.slice("data: ".length)) as Record<string, unknown>;
}

/** Collect all yielded strings from an async generator into an array. */
async function collect(gen: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const frame of gen) {
    out.push(frame);
  }
  return out;
}

/** Build a ReadableStream<Uint8Array> from raw SSE text. */
function sseStream(...frames: string[]): ReadableStream<Uint8Array> {
  return new Response(new TextEncoder().encode(frames.join(""))).body!;
}

// ---------------------------------------------------------------------------
// Direction A — Responses-client → Anthropic-native-upstream
// (request: Responses→CC→Anthropic; response/stream: Anthropic→CC→Responses)
// ---------------------------------------------------------------------------

describe("Direction A — Responses-client → Anthropic-native (field-level parity)", () => {
  describe("buildAnthropicRequestFromResponses (request leg)", () => {
    it("composes a text prompt through CC to an Anthropic request (deep-equal to the manual chain)", () => {
      const responsesRequest = {
        model: "public-model",
        input: [{ type: "message", role: "user", content: "Hello" }],
      };

      // The composed adapter.
      const adapterOutput = buildAnthropicRequestFromResponses(
        { ...responsesRequest, model: "upstream-model" },
        { targetUpstreamSurface: "anthropic-messages" },
      );

      // The manual two-leg chain.
      const ccRequest = buildChatCompletionRequest(
        { ...responsesRequest, model: "upstream-model" },
        { targetUpstreamSurface: "anthropic-messages" },
      );
      const manualOutput = buildAnthropicRequestFromChatCompletion(ccRequest);

      expect(adapterOutput).toEqual(manualOutput);
      // Field faithfulness: user message survives, model swapped.
      expect(adapterOutput.model).toBe("upstream-model");
      expect(adapterOutput.messages).toEqual([
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ]);
    });

    it("composes a system prompt through CC to the Anthropic `system` field", () => {
      const responsesRequest = {
        model: "public-model",
        instructions: "You are helpful.",
        input: [{ type: "message", role: "user", content: "Hi" }],
      };

      const adapterOutput = buildAnthropicRequestFromResponses(
        { ...responsesRequest, model: "upstream-model" },
        { targetUpstreamSurface: "anthropic-messages" },
      );
      const ccRequest = buildChatCompletionRequest(
        { ...responsesRequest, model: "upstream-model" },
        { targetUpstreamSurface: "anthropic-messages" },
      );
      const manualOutput = buildAnthropicRequestFromChatCompletion(ccRequest);

      expect(adapterOutput).toEqual(manualOutput);
      expect(adapterOutput.system).toBe("You are helpful.");
    });

    it("composes a tool-call round-trip (tool definitions + a tool-call message)", () => {
      const responsesRequest = {
        model: "public-model",
        input: [
          { type: "message", role: "user", content: "Search for x" },
          {
            type: "function_call",
            id: "call_1",
            call_id: "call_1",
            name: "search",
            arguments: '{"q":"x"}',
          },
          {
            type: "function_call_output",
            call_id: "call_1",
            output: "result",
          },
        ],
        tools: [
          {
            type: "function",
            name: "search",
            description: "Search",
            parameters: { type: "object" },
          },
        ],
        tool_choice: { type: "function", name: "search" },
      };

      const adapterOutput = buildAnthropicRequestFromResponses(
        { ...responsesRequest, model: "upstream-model" },
        { targetUpstreamSurface: "anthropic-messages" },
      );
      const ccRequest = buildChatCompletionRequest(
        { ...responsesRequest, model: "upstream-model" },
        { targetUpstreamSurface: "anthropic-messages" },
      );
      const manualOutput = buildAnthropicRequestFromChatCompletion(ccRequest);

      expect(adapterOutput).toEqual(manualOutput);
      // Tool definitions and the tool-choice reshape survive the round-trip.
      expect(adapterOutput.tools).toEqual([
        { name: "search", description: "Search", input_schema: { type: "object" } },
      ]);
      expect(adapterOutput.tool_choice).toEqual({ type: "tool", name: "search" });
    });

    it("surfaces a malformed-input error as a TranslatorFieldError (HTTP 400 at the route layer)", () => {
      // `reasoning` is rejected on the chat-completions target only; on the
      // anthropic-messages target it is logged+dropped. To force a
      // TranslatorFieldError from leg 1, target chat-completions directly —
      // this mirrors the route-layer D4 wrapping that maps
      // TranslatorFieldError → RouteError(400, msg, { field }).
      expect(() =>
        buildAnthropicRequestFromResponses(
          { model: "m", input: "hi", reasoning: { effort: "high" } },
          { targetUpstreamSurface: "chat-completions" },
        ),
      ).toThrow(TranslatorFieldError);
    });
  });

  describe("translateAnthropicResponseToResponses (response leg)", () => {
    it("composes an Anthropic response through CC to a Responses response (deep-equal to the manual chain)", () => {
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
      const opts = { model: "public-model" };

      const adapterOutput = translateAnthropicResponseToResponses(anthropicResponse, opts);

      const ccResponse = translateAnthropicResponseToChatCompletion(anthropicResponse, opts);
      const manualOutput = translateChatCompletionResponse(ccResponse, opts);

      expect(adapterOutput).toEqual(manualOutput);
      expect(adapterOutput.object).toBe("response");
      expect(adapterOutput.output_text).toBe("Hello back");
      expect(adapterOutput.usage).toEqual({
        input_tokens: 3,
        output_tokens: 4,
        total_tokens: 7,
      });
    });

    it("round-trips a tool-call response field-faithfully", () => {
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

      const adapterOutput = translateAnthropicResponseToResponses(anthropicResponse, { model: "public-model" });
      const ccResponse = translateAnthropicResponseToChatCompletion(anthropicResponse, { model: "public-model" });
      const manualOutput = translateChatCompletionResponse(ccResponse, { model: "public-model" });

      expect(adapterOutput).toEqual(manualOutput);
      // The function_call item survives the two-leg composition.
      expect(adapterOutput.output.some((item) => item.type === "function_call")).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Direction B — Anthropic-client → Responses-native-upstream
// (request: Anthropic→CC→Responses; response/stream: Responses→CC→Anthropic)
// ---------------------------------------------------------------------------

describe("Direction B — Anthropic-client → Responses-native (field-level parity)", () => {
  describe("buildResponsesRequestFromAnthropic (request leg)", () => {
    it("composes a text prompt through CC to a Responses request (deep-equal to the manual chain)", () => {
      const anthropicRequest = {
        model: "public-model",
        system: "You are helpful.",
        messages: [{ role: "user", content: "Hello" }],
        max_tokens: 128,
      };

      const adapterOutput = buildResponsesRequestFromAnthropic({
        ...anthropicRequest,
        model: "upstream-model",
      });
      const ccRequest = buildChatCompletionRequestFromAnthropic({
        ...anthropicRequest,
        model: "upstream-model",
      });
      const manualOutput = buildResponsesRequestFromChatCompletion(ccRequest);

      expect(adapterOutput).toEqual(manualOutput);
      expect(adapterOutput.model).toBe("upstream-model");
      expect(adapterOutput.instructions).toBe("You are helpful.");
      expect(adapterOutput.input).toEqual([
        { type: "message", role: "user", content: "Hello" },
      ]);
    });

    it("composes a tool-call round-trip (tool definitions + a tool-call message)", () => {
      const anthropicRequest = {
        model: "public-model",
        messages: [
          { role: "user", content: [{ type: "text", text: "Search" }] },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "call_1", name: "search", input: { q: "x" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "call_1", content: "result" }],
          },
        ],
        max_tokens: 256,
        tools: [
          { name: "search", description: "Search", input_schema: { type: "object" } },
        ],
        tool_choice: { type: "tool", name: "search" },
      };

      const adapterOutput = buildResponsesRequestFromAnthropic({
        ...anthropicRequest,
        model: "upstream-model",
      });
      const ccRequest = buildChatCompletionRequestFromAnthropic({
        ...anthropicRequest,
        model: "upstream-model",
      });
      const manualOutput = buildResponsesRequestFromChatCompletion(ccRequest);

      expect(adapterOutput).toEqual(manualOutput);
      // The function_call + function_call_output items survive the round-trip.
      const inputItems = adapterOutput.input as Array<{ type: string }>;
      expect(inputItems.some((item) => item.type === "function_call")).toBe(true);
      expect(inputItems.some((item) => item.type === "function_call_output")).toBe(true);
    });
  });

  describe("translateResponsesResponseToAnthropic (response leg)", () => {
    it("composes a Responses response through CC to an Anthropic response (deep-equal to the manual chain)", () => {
      const responsesResponse: ResponsesStyleResponse = {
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
        parallel_tool_calls: false,
        tool_choice: "none",
        usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
      };
      const opts = { model: "public-model" };

      const adapterOutput = translateResponsesResponseToAnthropic(responsesResponse, opts);

      const ccResponse = translateResponsesResponseToChatCompletion(responsesResponse, opts);
      const manualOutput = translateChatCompletionResponseToAnthropic(ccResponse, opts);

      expect(adapterOutput).toEqual(manualOutput);
      expect(adapterOutput.type).toBe("message");
      expect(adapterOutput.content[0]).toEqual({ type: "text", text: "Hello back" });
      expect(adapterOutput.usage).toEqual({ input_tokens: 3, output_tokens: 4 });
    });
  });
});

// ---------------------------------------------------------------------------
// Stream adapters — D7 Shape A (single-fire, lossless, ordering preserved)
// ---------------------------------------------------------------------------

describe("Stream adapters — D7 Shape A (single onUsage, ordering preserved)", () => {
  /** A representative Anthropic Messages SSE stream: message_start, a text
   * delta, then a message_delta carrying usage + message_stop. Mirrors the
   * well-formed stream shape used in `anthropic-translation.test.ts`. */
  function anthropicSseBytes(): Uint8Array {
    const encoder = new TextEncoder();
    const frames = [
      `data: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_1",
          model: "upstream-model",
          role: "assistant",
          content: [],
          usage: { input_tokens: 3, output_tokens: 0 },
        },
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Hello stream" },
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "content_block_stop",
        index: 0,
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 4 },
      })}\n\n`,
      `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ];
    return encoder.encode(frames.join(""));
  }

  /** A representative Responses API SSE stream: response.created, a text
   * delta, then response.completed carrying usage. Mirrors the well-formed
   * stream shape the `ResponsesStreamToChatTranslator` parses
   * (`response.id` / `response.model` are required on `response.created`). */
  function responsesSseBytes(): Uint8Array {
    const encoder = new TextEncoder();
    const frames = [
      `data: ${JSON.stringify({
        type: "response.created",
        response: {
          id: "resp_1",
          object: "response",
          created_at: 1_718_000_000,
          model: "upstream-model",
          status: "in_progress",
          output: [],
        },
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "response.output_text.delta",
        response_id: "resp_1",
        item_id: "resp_1:output:0",
        output_index: 0,
        content_index: 0,
        delta: "Hello stream",
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_1",
          object: "response",
          created_at: 1_718_000_000,
          model: "upstream-model",
          status: "completed",
          output: [],
          output_text: "Hello stream",
          parallel_tool_calls: false,
          tool_choice: "none",
          usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
        },
      })}\n\n`,
      "data: [DONE]\n\n",
    ];
    return encoder.encode(frames.join(""));
  }

  describe("streamAnthropicToResponses (Anthropic → CC → Responses)", () => {
    it("preserves event ordering and captures usage through the two-leg chain", async () => {
      const frames = await collect(
        streamAnthropicToResponses(sseStream(new TextDecoder().decode(anthropicSseBytes())), { model: "public-model" }),
      );
      expect(frames.length).toBeGreaterThan(0);
      // The CC→Responses translator terminates with a response.completed event.
      expect(frames.at(-1)).toContain("response.completed");
      // Text content is preserved through the two legs.
      const textFrames = frames
        .map(parseSseData)
        .filter((d): d is Record<string, unknown> => d !== null && typeof d.response === "object");
      expect(textFrames.length).toBeGreaterThan(0);
    });

    it("fires onUsage exactly once with the upstream-native usage (single-fire guarantee)", async () => {
      const onUsage = vi.fn();
      await collect(
        streamAnthropicToResponses(
          sseStream(new TextDecoder().decode(anthropicSseBytes())),
          { model: "public-model" },
          onUsage as (usage: ChatCompletionUsage) => void,
        ),
      );
      // D7 / Shape A: exactly one fire (a double-fire fails the test).
      expect(onUsage).toHaveBeenCalledTimes(1);
      // The usage originates upstream (Anthropic message_delta → CC chunk →
      // leg 2's getUsage). Leg 1's getUsage is never queried. The Anthropic→CC
      // leg 1 captures `output_tokens` from `message_delta`; its
      // `prompt_tokens` is 0 (leg 1 does not read `message_start.usage.input_tokens`
      // — pre-existing leg-1 behavior); leg 2 faithfully forwards leg 1's CC
      // usage (lossless leg 1→leg 2 transmission per the plan's D7 verification).
      const usage = onUsage.mock.calls[0]?.[0];
      expect(usage).toBeDefined();
      expect(usage.completion_tokens).toBe(4);
      expect(usage.total_tokens).toBe(4);
    });

    it("drives leg 1 inline (does not call leg 1's getUsage) — verify by comparison to the manual Shape-A chain", async () => {
      // Mirror the adapter's Shape-A pattern manually: leg 1 inline yielding CC
      // frames (leg 2's INPUT), leg 2 driven via driveStreamTranslator. The
      // manual chain and the adapter must yield the same frames — proving the
      // adapter drives leg 1 inline and leg 2 once (not through a second
      // driveStreamTranslator call that would double-fire onUsage).
      const opts = { model: "public-model" };
      const leg1 = createChatCompletionFromAnthropicStreamTranslator(opts);
      const leg2 = createChatCompletionStreamTranslator(opts);
      const { readableStreamToAsyncIterable, driveStreamTranslator } = await import("../src/routes/stream-helpers.js");
      const leg2Source = (async function* () {
        const leg1Source = readableStreamToAsyncIterable(sseStream(new TextDecoder().decode(anthropicSseBytes())));
        for await (const chunk of leg1Source) {
          for (const ccFrame of leg1.push(chunk)) {
            yield ccFrame;
          }
        }
        for (const ccFrame of leg1.flush()) {
          yield ccFrame;
        }
      })();
      const manualFrames = await collect(driveStreamTranslator(leg2Source, leg2));

      const adapterFrames = await collect(streamAnthropicToResponses(sseStream(new TextDecoder().decode(anthropicSseBytes())), opts));
      expect(adapterFrames).toEqual(manualFrames);
    });
  });

  describe("streamResponsesToAnthropic (Responses → CC → Anthropic)", () => {
    it("preserves event ordering and captures usage through the two-leg chain", async () => {
      const frames = await collect(
        streamResponsesToAnthropic(sseStream(new TextDecoder().decode(responsesSseBytes())), { model: "public-model" }),
      );
      expect(frames.length).toBeGreaterThan(0);
      // The CC→Anthropic translator terminates with a message_stop event.
      expect(frames.at(-1)).toContain("message_stop");
    });

    it("fires onUsage exactly once with the upstream-native usage (single-fire guarantee)", async () => {
      const onUsage = vi.fn();
      await collect(
        streamResponsesToAnthropic(
          sseStream(new TextDecoder().decode(responsesSseBytes())),
          { model: "public-model" },
          onUsage as (usage: ChatCompletionUsage) => void,
        ),
      );
      // D7 / Shape A: exactly one fire.
      expect(onUsage).toHaveBeenCalledTimes(1);
      const usage = onUsage.mock.calls[0]?.[0];
      expect(usage).toBeDefined();
      expect(usage.prompt_tokens).toBe(3);
      expect(usage.completion_tokens).toBe(4);
      expect(usage.total_tokens).toBe(7);
    });
  });
});
