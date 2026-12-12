import { describe, expect, it, vi } from "vitest";

import { buildAnthropicRequestFromChatCompletion, buildChatCompletionRequestFromAnthropic } from "../src/translation/anthropic/request.js";
import { translateChatCompletionResponseToAnthropic } from "../src/translation/anthropic/response.js";
import { createAnthropicMessageStreamTranslator, createChatCompletionFromAnthropicStreamTranslator } from "../src/translation/anthropic/stream.js";
import { TranslatorFieldError } from "../src/translation/request.js";

function parseSseEvent(frame: string): { event: string; data: unknown } {
  const lines = frame.trim().split("\n");
  const eventLine = lines.find((line) => line.startsWith("event: "));
  const dataLine = lines.find((line) => line.startsWith("data: "));

  if (!eventLine || !dataLine) {
    throw new Error(`Invalid SSE frame: ${frame}`);
  }

  return {
    event: eventLine.slice("event: ".length),
    data: JSON.parse(dataLine.slice("data: ".length)),
  };
}

describe("buildChatCompletionRequestFromAnthropic", () => {
  it("maps Anthropic messages, tool definitions, and tool results to chat completions", () => {
    expect(
      buildChatCompletionRequestFromAnthropic({
        model: "claude-gateway",
        system: [{ type: "text", text: "Follow the instructions carefully." }],
        messages: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "I need to inspect the current directory." },
              {
                type: "tool_use",
                id: "toolu_1",
                name: "Bash",
                input: { command: "pwd" },
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: [{ type: "text", text: "/repo" }],
              },
            ],
          },
          {
            role: "user",
            content: [{ type: "text", text: "Now summarize it." }],
          },
        ],
        max_tokens: 2048,
        stream: true,
        tools: [
          {
            name: "Bash",
            description: "Execute a shell command",
            input_schema: {
              type: "object",
              properties: {
                command: { type: "string" },
              },
              required: ["command"],
            },
          },
        ],
        tool_choice: { type: "tool", name: "Bash" },
        metadata: {
          user_id: "user-123",
          ignored_object: { nested: true },
        },
      }),
    ).toEqual({
      model: "claude-gateway",
      messages: [
        {
          role: "system",
          content: "Follow the instructions carefully.",
        },
        {
          role: "assistant",
          content: "I need to inspect the current directory.",
          tool_calls: [
            {
              id: "toolu_1",
              type: "function",
              function: {
                name: "Bash",
                arguments: '{"command":"pwd"}',
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "toolu_1",
          content: "/repo",
        },
        {
          role: "user",
          content: "Now summarize it.",
        },
      ],
      max_completion_tokens: 2048,
      stream: true,
      tools: [
        {
          type: "function",
          function: {
            name: "Bash",
            description: "Execute a shell command",
            parameters: {
              type: "object",
              properties: {
                command: { type: "string" },
              },
              required: ["command"],
            },
          },
        },
      ],
      tool_choice: {
        type: "function",
        function: {
          name: "Bash",
        },
      },
      metadata: {
        user_id: "user-123",
      },
      user: "user-123",
    });
  });
});

describe("translateChatCompletionResponseToAnthropic", () => {
  it("maps text and tool calls into Anthropic message content blocks", () => {
    expect(
      translateChatCompletionResponseToAnthropic(
        {
          id: "chatcmpl-tool",
          object: "chat.completion",
          created: 1_718_000_000,
          model: "provider-internal-coder",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: "I inspected the directory.",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "Bash",
                      arguments: '{"command":"pwd"}',
                    },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          },
        },
        {
          model: "claude-gateway",
        },
      ),
    ).toEqual({
      id: "chatcmpl-tool",
      type: "message",
      role: "assistant",
      model: "claude-gateway",
      content: [
        {
          type: "text",
          text: "I inspected the directory.",
        },
        {
          type: "tool_use",
          id: "call_1",
          name: "Bash",
          input: {
            command: "pwd",
          },
        },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: {
        input_tokens: 10,
        output_tokens: 5,
      },
    });
  });
});

describe("createAnthropicMessageStreamTranslator", () => {
  it("translates chat completions SSE chunks into Anthropic message events", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    const firstBatch = translator.push(
      'data: {"id":"chatcmpl-stream","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"role":"assistant","content":"pong"},"finish_reason":null}]}\n\n',
    );
    const secondBatch = translator.push(
      'data: {"id":"chatcmpl-stream","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\ndata: [DONE]\n\n',
    );

    expect(parseSseEvent(firstBatch[0]!)).toEqual({
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: "chatcmpl-stream",
          type: "message",
          role: "assistant",
          model: "claude-gateway",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
          },
        },
      },
    });
    expect(parseSseEvent(firstBatch[1]!)).toEqual({
      event: "content_block_start",
      data: {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "text",
          text: "",
        },
      },
    });
    expect(parseSseEvent(firstBatch[2]!)).toEqual({
      event: "content_block_delta",
      data: {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "text_delta",
          text: "pong",
        },
      },
    });
    expect(parseSseEvent(secondBatch[0]!)).toEqual({
      event: "content_block_stop",
      data: {
        type: "content_block_stop",
        index: 0,
      },
    });
    expect(parseSseEvent(secondBatch[1]!)).toEqual({
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: {
          stop_reason: "end_turn",
          stop_sequence: null,
        },
        usage: {
          output_tokens: 1,
        },
      },
    });
    expect(parseSseEvent(secondBatch[2]!)).toEqual({
      event: "message_stop",
      data: {
        type: "message_stop",
      },
    });
  });

  // 2.1 — Upstream error mid-stream terminates and emits no further events.
  // Also satisfies "Upstream error type and message are preserved."
  it("terminates the stream and preserves error type/message when an upstream error arrives mid-stream", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    // First push: a valid content chunk so the stream has started.
    translator.push(
      'data: {"id":"chatcmpl-err","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"role":"assistant","content":"hello"},"finish_reason":null}]}\n\n',
    );

    // Second push: an upstream error.
    const errorBatch = translator.push(
      'data: {"error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
    );

    // Third push: another valid content chunk after the error.
    const afterErrorBatch = translator.push(
      'data: {"id":"chatcmpl-err","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"content":"world"},"finish_reason":null}]}\n\n',
    );

    expect(errorBatch).toHaveLength(1);
    expect(parseSseEvent(errorBatch[0]!)).toEqual({
      event: "error",
      data: {
        type: "error",
        error: {
          type: "overloaded_error",
          message: "Overloaded",
        },
      },
    });
    expect(afterErrorBatch).toEqual([]);
  });

  // 2.2 — Buffered frames after an upstream error are not emitted.
  it("drops buffered content frames that follow an error frame in the same push", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    const errorFrame =
      'data: {"error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
    const contentFrame =
      'data: {"id":"chatcmpl-buf","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"content":"dropped"},"finish_reason":null}]}\n\n';

    const batch = translator.push(`${errorFrame}${contentFrame}`);

    expect(batch).toHaveLength(1);
    expect(parseSseEvent(batch[0]!).event).toBe("error");
    // The content frame after the error is dropped: nothing follows the error.
  });

  // 2.3 — push and flush are no-ops after a terminal error.
  it("makes push and flush no-ops after a terminal error", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    translator.push(
      'data: {"id":"chatcmpl-noop","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\n',
    );
    translator.push('data: {"error":{"type":"overloaded_error","message":"Overloaded"}}\n\n');

    const pushAfter = translator.push(
      'data: {"id":"chatcmpl-noop","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"content":"world"},"finish_reason":null}]}\n\n',
    );
    const flushAfter = translator.flush();

    expect(pushAfter).toEqual([]);
    expect(flushAfter).toEqual([]);
  });

  // 2.4 — Missing error fields fall back to defaults.
  it("falls back to api_error and a default message when error fields are missing", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    const [errorFrame] = translator.push('data: {"error":{}}\n\n');

    expect(parseSseEvent(errorFrame!)).toEqual({
      event: "error",
      data: {
        type: "error",
        error: {
          type: "api_error",
          message: "Upstream stream returned an error.",
        },
      },
    });
  });

  // 2.5 — Non-object error payload is handled without throwing.
  it("does not throw and emits a terminal error when the error payload is a non-object", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    expect(() => translator.push('data: {"error":"boom"}\n\n')).not.toThrow();

    // The first push already emitted the terminal error; re-run on a fresh
    // translator to capture the event (the stream is terminal after the error).
    const fresh = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });
    const [errorFrame] = fresh.push('data: {"error":"boom"}\n\n');
    expect(parseSseEvent(errorFrame!)).toEqual({
      event: "error",
      data: {
        type: "error",
        error: {
          type: "api_error",
          message: "Upstream stream returned an error.",
        },
      },
    });
  });

  // 2.6 — Malformed JSON in SSE data (pattern ported from response-translation.test.ts).
  it("emits a terminal error when the SSE data is not valid JSON", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    const [errorFrame] = translator.push("data: {bad json}\n\n");

    expect(parseSseEvent(errorFrame!)).toEqual({
      event: "error",
      data: {
        type: "error",
        error: {
          type: "api_error",
          message: "upstream SSE data must be valid JSON.",
        },
      },
    });
  });

  // 2.7 — SSE frame missing a data field.
  it("emits a terminal error when an SSE frame has no data field", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    const [errorFrame] = translator.push("event: ping\n\n");

    expect(parseSseEvent(errorFrame!)).toEqual({
      event: "error",
      data: {
        type: "error",
        error: {
          type: "api_error",
          message: "upstream SSE frame is missing a data field.",
        },
      },
    });
  });

  // 2.8 — Incomplete SSE frame at stream end (carried-forward coverage).
  it("emits a terminal error on flush when the stream ends mid-frame", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    translator.push(
      'data: {"id":"chatcmpl-inc","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\n',
    );

    // A partial frame with no trailing delimiter remains in the buffer.
    translator.push('data: {"id":"chatcmpl-inc","object":"chat.completion.chunk"');
    const flushBatch = translator.flush();

    expect(flushBatch).toHaveLength(1);
    expect(parseSseEvent(flushBatch[0]!)).toEqual({
      event: "error",
      data: {
        type: "error",
        error: {
          type: "api_error",
          message: "upstream stream ended with an incomplete SSE frame.",
        },
      },
    });
  });

  // 2.9 — [DONE] before any chunks.
  it("emits a terminal error when [DONE] arrives before any upstream chunk", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    const [errorFrame] = translator.push("data: [DONE]\n\n");

    expect(parseSseEvent(errorFrame!)).toEqual({
      event: "error",
      data: {
        type: "error",
        error: {
          type: "api_error",
          message: "received [DONE] before any upstream response chunk.",
        },
      },
    });
  });

  // 2.10 — Identity field changes mid-stream.
  it("emits a terminal error when chunk.id changes mid-stream", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    translator.push(
      'data: {"id":"A","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"content":"first"},"finish_reason":null}]}\n\n',
    );
    const secondBatch = translator.push(
      'data: {"id":"B","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"content":"second"},"finish_reason":null}]}\n\n',
    );

    expect(secondBatch).toHaveLength(1);
    expect(parseSseEvent(secondBatch[0]!).event).toBe("error");
    expect(parseSseEvent(secondBatch[0]!).data).toMatchObject({
      type: "error",
      error: { type: "api_error", message: "chunk.id must stay consistent across the stream." },
    });
  });

  // 2.11 — Empty choices array.
  it("emits a terminal error when a non-terminal chunk has an empty choices array", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    const [errorFrame] = translator.push(
      'data: {"id":"chatcmpl-empty","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[]}\n\n',
    );

    expect(parseSseEvent(errorFrame!)).toEqual({
      event: "error",
      data: {
        type: "error",
        error: {
          type: "api_error",
          message: "chunk.choices must be a non-empty array.",
        },
      },
    });
  });

  // 2.12 — Tool-use block streaming.
  it("translates tool_calls streaming into Anthropic content_block lifecycle events", () => {
    const translator = createAnthropicMessageStreamTranslator({
      model: "claude-gateway",
    });

    const batch = translator.push(
      'data: {"id":"chatcmpl-tool","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","function":{"name":"Bash","arguments":"{\\"comm"}}]},"finish_reason":null}]}\n\n' +
        'data: {"id":"chatcmpl-tool","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"and\\":\\"pwd\\"}"}}]},"finish_reason":null}]}\n\n' +
        'data: {"id":"chatcmpl-tool","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n' +
        "data: [DONE]\n\n",
    );

    const events = batch.map((frame) => parseSseEvent(frame));
    const eventTypes = events.map((e) => e.event);

    expect(eventTypes).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);

    // content_block_start for the tool_use block.
    expect(events[1]!.data).toMatchObject({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "call_1", name: "Bash", input: {} },
    });

    // Two input_json_delta events carry the partial_json fragments in order.
    expect(events[2]!.data).toMatchObject({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"comm' },
    });
    expect(events[3]!.data).toMatchObject({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: 'and":"pwd"}' },
    });

    // message_delta carries the tool_use stop_reason and usage.
    expect(events[5]!.data).toMatchObject({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 1 },
    });
  });

  // 2.13 — Uncommon stop_reason mapping.
  it("maps uncommon finish_reason values to the corresponding Anthropic stop_reason", () => {
    const cases: Array<{ finishReason: string; stopReason: string }> = [
      { finishReason: "length", stopReason: "max_tokens" },
      { finishReason: "content_filter", stopReason: "refusal" },
    ];

    for (const { finishReason, stopReason } of cases) {
      const translator = createAnthropicMessageStreamTranslator({
        model: "claude-gateway",
      });

      const batch = translator.push(
        `data: {"id":"chatcmpl-stop","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n` +
          `data: {"id":"chatcmpl-stop","object":"chat.completion.chunk","created":1718000000,"model":"provider","choices":[{"index":0,"delta":{},"finish_reason":"${finishReason}"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n` +
          "data: [DONE]\n\n",
      );

      const events = batch.map((frame) => parseSseEvent(frame));
      const messageDelta = events.find((e) => e.event === "message_delta");
      expect(messageDelta!.data).toMatchObject({
        type: "message_delta",
        delta: { stop_reason: stopReason },
      });
    }
  });
});

// ---------------------------------------------------------------------------
// translation-fidelity: Anthropic thinking delta observability (gap 6)
// The reverse stream translator (Anthropic SSE → CC) drops thinking deltas but
// must log them once per translator instance.
// ---------------------------------------------------------------------------

describe("createChatCompletionFromAnthropicStreamTranslator — thinking deltas", () => {
  it("logs a warning once and drops thinking deltas across a multi-delta stream", () => {
    const warn = vi.fn();
    const translator = createChatCompletionFromAnthropicStreamTranslator({ model: "claude", log: { warn } });

    // message_start → content_block_start (text) → two thinking_delta events →
    // a text_delta → message_delta(stop) → message_stop.
    const frames =
      'data: {"type":"message_start","message":{"id":"msg_1","model":"claude","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"reasoning step 1"}}\n\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig"}}\n\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"answer"}}\n\n' +
      'data: {"type":"content_block_stop","index":0}\n\n' +
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n' +
      'data: {"type":"message_stop"}\n\n';

    const out = translator.push(frames);
    translator.flush();

    // Exactly one warn despite two thinking-shaped deltas.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatchObject({ deltaType: "thinking" });
    // The text delta still produced a CC chunk (thinking was dropped, not text).
    expect(out.length).toBeGreaterThan(0);
    const textChunk = out.find((f) => f.includes("answer"));
    expect(textChunk).toBeDefined();
  });

  it("does not log on a non-thinking stream", () => {
    const warn = vi.fn();
    const translator = createChatCompletionFromAnthropicStreamTranslator({ model: "claude", log: { warn } });

    const frames =
      'data: {"type":"message_start","message":{"id":"msg_2","model":"claude","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n' +
      'data: {"type":"content_block_stop","index":0}\n\n' +
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n' +
      'data: {"type":"message_stop"}\n\n';

    translator.push(frames);
    translator.flush();
    expect(warn).not.toHaveBeenCalled();
  });

  it("degrades to silent no-op when no logger is threaded", () => {
    const translator = createChatCompletionFromAnthropicStreamTranslator({ model: "claude" });
    expect(() =>
      translator.push(
        'data: {"type":"message_start","message":{"id":"msg_3","model":"claude","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"x"}}\n\n',
      ),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// translation-fidelity: remote image URLs to Anthropic (gap 7)
// ---------------------------------------------------------------------------

describe("buildAnthropicRequestFromChatCompletion — image URL handling", () => {
  it("passes an https image URL through as a url source", () => {
    const req = buildAnthropicRequestFromChatCompletion({
      model: "claude",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image_url", image_url: { url: "https://example.com/cat.png" } },
          ],
        },
      ],
    });
    const block = req.messages[0]!.content!.find((b) => (b as { type: string }).type === "image");
    expect(block).toEqual({
      type: "image",
      source: { type: "url", url: "https://example.com/cat.png" },
    });
  });

  it("still maps data: URLs to the base64 path", () => {
    const req = buildAnthropicRequestFromChatCompletion({
      model: "claude",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
            },
          ],
        },
      ],
    });
    const block = req.messages[0]!.content!.find((b) => (b as { type: string }).type === "image");
    expect(block).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
    });
  });

  it("throws a field error for a malformed image URL string", () => {
    expect(() =>
      buildAnthropicRequestFromChatCompletion({
        model: "claude",
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: "not a url" } },
            ],
          },
        ],
      }),
    ).toThrowError(TranslatorFieldError);
  });
});

// ---------------------------------------------------------------------------
// translation-fidelity: url source round-trips in the forward Anthropic→CC
// image translator (gap 7 round-trip).
// ---------------------------------------------------------------------------

describe("buildChatCompletionRequestFromAnthropic — url image source round-trips", () => {
  it("maps an Anthropic url image source to a CC image_url carrying the same URL", () => {
    const req = buildChatCompletionRequestFromAnthropic({
      model: "claude",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", source: { type: "url", url: "https://example.com/dog.png" } },
          ],
        },
      ],
    });
    const imagePart = req.messages[0]!.content!.find(
      (p) => (p as { type: string }).type === "image_url",
    );
    expect(imagePart).toEqual({
      type: "image_url",
      image_url: { url: "https://example.com/dog.png" },
    });
  });
});
