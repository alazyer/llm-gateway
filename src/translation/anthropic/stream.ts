import type {
  AnthropicMessageResponse,
  AnthropicTextBlock,
  AnthropicStopReason,
  AnthropicToolUseBlock,
  ChatCompletionChoice,
  ChatCompletionUsage,
} from "../../contracts.js";
import { mapChatFinishReasonToAnthropic, mapAnthropicStopReasonToChat } from "./response.js";
import { isRecord, expectString, expectNumber, formatSseEvent, extractDataFrame } from "../../shared.js";

interface AnthropicStreamTranslationOptions {
  model?: string;
}

interface ChatCompletionStreamChunk {
  id?: string;
  created?: number;
  model?: string;
  choices?: ChatCompletionChoice[];
  usage?: ChatCompletionUsage;
  error?: {
    message?: unknown;
    type?: unknown;
  };
}

interface ToolCallState {
  blockIndex: number;
  id: string;
  name: string;
  inputText: string;
}

function getFirstChoice(choices: ChatCompletionChoice[], context: string): ChatCompletionChoice {
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error(`${context}.choices must be a non-empty array.`);
  }

  const [choice] = choices;
  if (!choice || !isRecord(choice)) {
    throw new Error(`${context}.choices[0] must be an object.`);
  }

  return choice;
}

function buildEmptyMessage(
  id: string,
  model: string,
): AnthropicMessageResponse {
  return {
    id,
    type: "message",
    role: "assistant",
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
    },
  };
}

function createAnthropicMessageStartEvent(
  message: AnthropicMessageResponse,
): string {
  return formatSseEvent("message_start", {
    type: "message_start",
    message: {
      ...message,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: message.usage.input_tokens,
        output_tokens: 0,
      },
    },
  });
}

function createAnthropicTextBlockEvents(
  block: AnthropicTextBlock,
  index: number,
): string[] {
  const events = [
    formatSseEvent("content_block_start", {
      type: "content_block_start",
      index,
      content_block: {
        type: "text",
        text: "",
      },
    }),
  ];

  if (block.text.length > 0) {
    events.push(
      formatSseEvent("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: {
          type: "text_delta",
          text: block.text,
        },
      }),
    );
  }

  events.push(
    formatSseEvent("content_block_stop", {
      type: "content_block_stop",
      index,
    }),
  );

  return events;
}

function createAnthropicToolUseBlockEvents(
  block: AnthropicToolUseBlock,
  index: number,
): string[] {
  const events = [
    formatSseEvent("content_block_start", {
      type: "content_block_start",
      index,
      content_block: {
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: {},
      },
    }),
  ];

  const partialJson = JSON.stringify(block.input);
  if (partialJson !== "{}") {
    events.push(
      formatSseEvent("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: {
          type: "input_json_delta",
          partial_json: partialJson,
        },
      }),
    );
  }

  events.push(
    formatSseEvent("content_block_stop", {
      type: "content_block_stop",
      index,
    }),
  );

  return events;
}

export function createAnthropicMessageResponseStream(
  message: AnthropicMessageResponse,
): string[] {
  const events = [createAnthropicMessageStartEvent(message)];

  message.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push(...createAnthropicTextBlockEvents(block, index));
      return;
    }

    events.push(...createAnthropicToolUseBlockEvents(block, index));
  });

  events.push(
    formatSseEvent("message_delta", {
      type: "message_delta",
      delta: {
        stop_reason: message.stop_reason,
        stop_sequence: message.stop_sequence,
      },
      usage: {
        output_tokens: message.usage.output_tokens,
      },
    }),
  );
  events.push(formatSseEvent("message_stop", { type: "message_stop" }));

  return events;
}

export class AnthropicMessageStreamTranslator {
  private readonly decoder = new TextDecoder();
  private readonly options: AnthropicStreamTranslationOptions;
  private buffer = "";
  private started = false;
  private terminal = false;
  private messageStartEmitted = false;
  private responseId?: string;
  private createdAt?: number;
  private model?: string;
  private finishReason: AnthropicStopReason | null = null;
  private activeTextBlockIndex: number | null = null;
  private textValue = "";
  private toolStates = new Map<number, ToolCallState>();
  private blockCount = 0;
  private usage?: ChatCompletionUsage;

  public constructor(options: AnthropicStreamTranslationOptions = {}) {
    this.options = options;
  }

  public getUsage(): ChatCompletionUsage | undefined { return this.usage; }

  public push(chunk: string | Uint8Array): string[] {
    if (this.terminal) {
      return [];
    }

    this.buffer +=
      typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    this.buffer = this.buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    const frames: string[] = [];

    while (true) {
      const delimiterIndex = this.buffer.indexOf("\n\n");
      if (delimiterIndex === -1) {
        break;
      }

      const frame = this.buffer.slice(0, delimiterIndex);
      this.buffer = this.buffer.slice(delimiterIndex + 2);

      if (frame.trim().length === 0) {
        continue;
      }

      frames.push(...this.translateFrame(frame));
      if (this.terminal) {
        this.buffer = "";
        break;
      }
    }

    return frames;
  }

  public flush(): string[] {
    if (this.terminal) {
      return [];
    }

    if (this.buffer.trim().length > 0) {
      return [this.fail("upstream stream ended with an incomplete SSE frame.")];
    }

    if (!this.started) {
      return [];
    }

    return [this.fail("upstream stream ended before the Anthropic message completed.")];
  }

  private translateFrame(frame: string): string[] {
    const data = extractDataFrame(frame);
    if (data === null) {
      return [this.fail("upstream SSE frame is missing a data field.")];
    }

    if (data === "[DONE]") {
      return this.complete();
    }

    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      return [this.fail("upstream SSE data must be valid JSON.")];
    }

    if (!isRecord(payload)) {
      return [this.fail("upstream SSE data must decode to an object.")];
    }

    if (payload.error !== undefined) {
      const error = isRecord(payload.error) ? payload.error : {};
      const type = typeof error.type === "string" ? error.type : "api_error";
      const message =
        typeof error.message === "string"
          ? error.message
          : "Upstream stream returned an error.";
      return [this.fail(message, type)];
    }

    try {
      return this.handleChunk(payload as ChatCompletionStreamChunk);
    } catch (error) {
      return [
        this.fail(error instanceof Error ? error.message : String(error)),
      ];
    }
  }

  private handleChunk(chunk: ChatCompletionStreamChunk): string[] {
    const id = expectString(chunk.id, "chunk.id");
    const createdAt = expectNumber(chunk.created, "chunk.created");
    const upstreamModel = expectString(chunk.model, "chunk.model");
    const model = this.options.model ?? upstreamModel;

    if (!this.started) {
      this.started = true;
      this.responseId = id;
      this.createdAt = createdAt;
      this.model = model;
    } else {
      this.assertStableIdentity(id, createdAt, model);
    }

    const events: string[] = [];
    if (!this.messageStartEmitted) {
      this.messageStartEmitted = true;
      events.push(
        formatSseEvent("message_start", {
          type: "message_start",
          message: buildEmptyMessage(this.responseId!, this.model!),
        }),
      );
    }

    const choice = getFirstChoice(chunk.choices ?? [], "chunk");
    const delta = choice.delta;

    if (delta?.content !== undefined) {
      if (this.activeTextBlockIndex === null) {
        this.activeTextBlockIndex = this.blockCount++;
        events.push(
          formatSseEvent("content_block_start", {
            type: "content_block_start",
            index: this.activeTextBlockIndex,
            content_block: {
              type: "text",
              text: "",
            },
          }),
        );
      }

      const text = expectString(delta.content, "chunk.choices[0].delta.content");
      this.textValue += text;
      events.push(
        formatSseEvent("content_block_delta", {
          type: "content_block_delta",
          index: this.activeTextBlockIndex,
          delta: {
            type: "text_delta",
            text,
          },
        }),
      );
    }

    for (const toolDelta of delta?.tool_calls ?? []) {
      const toolIndex = expectNumber(toolDelta.index, "chunk.choices[0].delta.tool_calls[].index");
      let state = this.toolStates.get(toolIndex);
      if (!state) {
        state = {
          blockIndex: this.blockCount++,
          id: toolDelta.id ?? `${this.responseId!}:tool:${toolIndex}`,
          name: toolDelta.function?.name ?? "tool",
          inputText: "",
        };
        this.toolStates.set(toolIndex, state);
        events.push(
          formatSseEvent("content_block_start", {
            type: "content_block_start",
            index: state.blockIndex,
            content_block: {
              type: "tool_use",
              id: state.id,
              name: state.name,
              input: {},
            },
          }),
        );
      }

      if (toolDelta.id) {
        state.id = toolDelta.id;
      }

      if (toolDelta.function?.name) {
        state.name = toolDelta.function.name;
      }

      if (toolDelta.function?.arguments) {
        const partialJson = expectString(
          toolDelta.function.arguments,
          "chunk.choices[0].delta.tool_calls[].function.arguments",
        );
        state.inputText += partialJson;
        events.push(
          formatSseEvent("content_block_delta", {
            type: "content_block_delta",
            index: state.blockIndex,
            delta: {
              type: "input_json_delta",
              partial_json: partialJson,
            },
          }),
        );
      }
    }

    if (chunk.usage !== undefined) {
      this.usage = chunk.usage;
    }

    if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
      this.finishReason = mapChatFinishReasonToAnthropic(choice.finish_reason);
      events.push(...this.complete());
    }

    return events;
  }

  private complete(): string[] {
    if (this.terminal) {
      return [];
    }

    if (!this.started) {
      return [this.fail("received [DONE] before any upstream response chunk.")];
    }

    this.terminal = true;

    const events: string[] = [];

    const blockStops: number[] = [];
    if (this.activeTextBlockIndex !== null) {
      blockStops.push(this.activeTextBlockIndex);
      this.activeTextBlockIndex = null;
    }

    for (const toolState of this.toolStates.values()) {
      blockStops.push(toolState.blockIndex);
    }
    blockStops.sort((left, right) => left - right);

    for (const blockIndex of blockStops) {
      events.push(
        formatSseEvent("content_block_stop", {
          type: "content_block_stop",
          index: blockIndex,
        }),
      );
    }
    this.toolStates.clear();

    events.push(
      formatSseEvent("message_delta", {
        type: "message_delta",
        delta: {
          stop_reason: this.finishReason,
          stop_sequence: null,
        },
        usage: {
          output_tokens: this.usage?.completion_tokens ?? 0,
        },
      }),
    );
    events.push(formatSseEvent("message_stop", { type: "message_stop" }));

    return events;
  }

  private assertStableIdentity(id: string, createdAt: number, model: string): void {
    if (this.responseId !== id) {
      throw new Error("chunk.id must stay consistent across the stream.");
    }

    if (this.createdAt !== createdAt) {
      throw new Error("chunk.created must stay consistent across the stream.");
    }

    if (this.model !== model) {
      throw new Error("chunk.model must stay consistent across the stream.");
    }
  }

  private fail(message: string, type: string = "api_error"): string {
    this.terminal = true;
    return formatSseEvent("error", {
      type: "error",
      error: {
        type,
        message,
      },
    });
  }
}

export function createAnthropicMessageStreamTranslator(
  options: AnthropicStreamTranslationOptions = {},
): AnthropicMessageStreamTranslator {
  return new AnthropicMessageStreamTranslator(options);
}

// ---------------------------------------------------------------------------
// Reverse direction: Anthropic Messages SSE stream → Chat Completions stream.
//
// This is the inverse of {@link AnthropicMessageStreamTranslator} (Task 5.1):
// an `anthropic-messages`-native upstream emits Anthropic SSE events
// (`message_start`, `content_block_start`, `content_block_delta` carrying
// `text_delta` / `input_json_delta`, `content_block_stop`, `message_delta`,
// `message_stop`), and a `chat-completions` client surface needs
// `chat.completion.chunk` frames. The translator buffers raw upstream bytes,
// splits on `\n\n`, parses each SSE data frame, and emits CC chunks: text
// deltas become `delta.content`; `input_json_delta` fragments become
// `delta.tool_calls[].function.arguments` fragments; `message_delta.stop_reason`
// becomes the final `finish_reason`.
// ---------------------------------------------------------------------------

interface AnthropicStreamToChatOptions {
  model?: string;
  /** Logger for the thinking-delta drop observability path; absent → silent. */
  log?: { warn(context: unknown, message?: string): void };
}

/** Per-tool-call accumulator while streaming an Anthropic `tool_use` block. */
interface ChatToolCallStreamState {
  index: number;
  id?: string | undefined;
  name?: string | undefined;
}

class AnthropicStreamToChatTranslator {
  private readonly decoder = new TextDecoder();
  private readonly options: AnthropicStreamToChatOptions;
  private buffer = "";
  private terminal = false;
  private started = false;
  private responseId = "";
  private createdAt = 0;
  private model = "";
  private nextToolIndex = 0;
  /** Map Anthropic content_block index → CC tool-call stream state. */
  private readonly toolBlocks = new Map<number, ChatToolCallStreamState>();
  private usage?: ChatCompletionUsage;
  /** Once-per-instance guard so a multi-delta thinking stream logs once, not per delta. */
  private thinkingDroppedLogged = false;

  public constructor(options: AnthropicStreamToChatOptions = {}) {
    this.options = options;
  }

  public getUsage(): ChatCompletionUsage | undefined { return this.usage; }

  public push(chunk: string | Uint8Array): string[] {
    if (this.terminal) {
      return [];
    }

    this.buffer +=
      typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    this.buffer = this.buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    const frames: string[] = [];
    while (true) {
      const delimiterIndex = this.buffer.indexOf("\n\n");
      if (delimiterIndex === -1) {
        break;
      }
      const frame = this.buffer.slice(0, delimiterIndex);
      this.buffer = this.buffer.slice(delimiterIndex + 2);
      if (frame.trim().length === 0) {
        continue;
      }
      frames.push(...this.translateFrame(frame));
      if (this.terminal) {
        this.buffer = "";
        break;
      }
    }
    return frames;
  }

  public flush(): string[] {
    if (this.terminal) {
      return [];
    }
    if (this.buffer.trim().length > 0) {
      return [this.fail("upstream stream ended with an incomplete SSE frame.")];
    }
    if (!this.started) {
      return [];
    }
    return [this.fail("upstream stream ended before the Anthropic message completed.")];
  }

  private translateFrame(frame: string): string[] {
    const data = extractDataFrame(frame);
    if (data === null) {
      return [this.fail("upstream SSE frame is missing a data field.")];
    }
    if (data === "[DONE]") {
      return this.complete(null);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      return [this.fail("upstream SSE data must be valid JSON.")];
    }
    if (!isRecord(payload)) {
      return [this.fail("upstream SSE data must decode to an object.")];
    }

    if (payload.type === "error" || payload.error !== undefined) {
      const error = isRecord(payload.error) ? payload.error : {};
      const type = typeof error.type === "string" ? error.type : "api_error";
      const message =
        typeof error.message === "string"
          ? error.message
          : "Upstream stream returned an error.";
      return [this.fail(message, type)];
    }

    try {
      return this.handleEvent(payload);
    } catch (error) {
      return [this.fail(error instanceof Error ? error.message : String(error))];
    }
  }

  private handleEvent(event: Record<string, unknown>): string[] {
    const type = expectString(event.type, "event.type");
    switch (type) {
      case "message_start": {
        const message = isRecord(event.message) ? event.message : {};
        this.started = true;
        this.responseId = expectString(message.id ?? event.id, "message_start.id");
        this.model = this.options.model ?? expectString(message.model ?? event.model, "message_start.model");
        this.createdAt = Math.floor(Date.now() / 1000);
        // Emit an initial empty role chunk to establish the assistant stream.
        return [this.formatChunk({ delta: { role: "assistant", content: "" }, finishReason: null })];
      }
      case "content_block_start": {
        const index = expectNumber(event.index, "content_block_start.index");
        const block = isRecord(event.content_block) ? event.content_block : {};
        const blockType = expectString(block.type, "content_block_start.content_block.type");
        if (blockType === "tool_use") {
          const state: ChatToolCallStreamState = {
            index: this.nextToolIndex++,
            id: typeof block.id === "string" ? block.id : undefined,
            name: typeof block.name === "string" ? block.name : undefined,
          };
          this.toolBlocks.set(index, state);
          // Emit the tool-call id + name up front so the client can associate
          // subsequent argument fragments.
          return [
            this.formatChunk({
              delta: {
                tool_calls: [
                  {
                    index: state.index,
                    ...(state.id !== undefined ? { id: state.id } : {}),
                    type: "function",
                    function: {
                      name: state.name ?? "tool",
                      arguments: "",
                    },
                  },
                ],
              },
              finishReason: null,
            }),
          ];
        }
        // Text block start: nothing to emit (the deltas carry the content).
        return [];
      }
      case "content_block_delta": {
        const delta = isRecord(event.delta) ? event.delta : {};
        const deltaType = expectString(delta.type, "content_block_delta.delta.type");
        if (deltaType === "text_delta") {
          const text = expectString(delta.text, "content_block_delta.delta.text");
          return [this.formatChunk({ delta: { content: text }, finishReason: null })];
        }
        if (deltaType === "input_json_delta") {
          const partialJson = expectString(
            delta.partial_json,
            "content_block_delta.delta.partial_json",
          );
          const blockIndex = expectNumber(event.index, "content_block_delta.index");
          const state = this.toolBlocks.get(blockIndex);
          if (!state) {
            return [this.fail(`content_block_delta references unknown tool block ${blockIndex}.`)];
          }
          return [
            this.formatChunk({
              delta: {
                tool_calls: [
                  {
                    index: state.index,
                    function: { arguments: partialJson },
                  },
                ],
              },
              finishReason: null,
            }),
          ];
        }
        // `thinking` / `thinking_delta` / `signature_delta` deltas have no
        // Chat Completions representation — CC stream chunks carry `delta.content`
        // and `delta.tool_calls` only. Drop them, but emit `log.warn` once per
        // translator instance so a thin response from a thinking-capable model
        // is observable (a thinking stream emits many such deltas).
        if (
          deltaType === "thinking" ||
          deltaType === "thinking_delta" ||
          deltaType === "signature_delta"
        ) {
          if (!this.thinkingDroppedLogged) {
            this.thinkingDroppedLogged = true;
            this.options.log?.warn(
              { deltaType: "thinking", blockIndex: event.index },
              "anthropic thinking delta has no chat-completions equivalent; dropping",
            );
          }
          return [];
        }
        // Other unknown delta types are not represented in CC; skip silently.
        return [];
      }
      case "content_block_stop": {
        // No CC equivalent; the next message_delta carries the finish reason.
        return [];
      }
      case "message_delta": {
        const delta = isRecord(event.delta) ? event.delta : {};
        const stopReason = (delta.stop_reason ?? null) as AnthropicStopReason | null;
        const usage = isRecord(event.usage) ? event.usage : undefined;
        if (usage) {
          const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
          // Anthropic reports input_tokens on message_start.usage (not carried
          // per-delta); accumulate output_tokens here.
          this.usage = {
            prompt_tokens: this.usage?.prompt_tokens ?? 0,
            completion_tokens: outputTokens,
            total_tokens: (this.usage?.prompt_tokens ?? 0) + outputTokens,
          };
        }
        return this.complete(mapAnthropicStopReasonToChat(stopReason));
      }
      case "message_stop": {
        return this.complete(this.terminal ? null : "stop");
      }
      case "ping": {
        return [];
      }
      default: {
        return [];
      }
    }
  }

  private complete(finishReason: string | null): string[] {
    if (this.terminal) {
      return [];
    }
    this.terminal = true;
    const frames: string[] = [
      this.formatChunk({ delta: {}, finishReason: finishReason ?? "stop" }),
      "data: [DONE]\n\n",
    ];
    return frames;
  }

  private formatChunk(opts: {
    delta: Record<string, unknown>;
    finishReason: string | null;
  }): string {
    const chunk = {
      id: this.responseId,
      object: "chat.completion.chunk",
      created: this.createdAt,
      model: this.model,
      choices: [
        {
          index: 0,
          delta: opts.delta,
          finish_reason: opts.finishReason,
        },
      ],
      ...(this.usage && opts.finishReason !== null ? { usage: this.usage } : {}),
    };
    return `data: ${JSON.stringify(chunk)}\n\n`;
  }

  private fail(message: string, type: string = "api_error"): string {
    this.terminal = true;
    return formatSseEvent("error", {
      type: "error",
      error: { type, message },
    });
  }
}

/**
 * Create an Anthropic SSE → Chat Completions stream translator (the inverse of
 * {@link createAnthropicMessageStreamTranslator}). Used when an
 * `anthropic-messages`-native upstream model streams a response back to a
 * `chat-completions` client surface.
 */
export function createChatCompletionFromAnthropicStreamTranslator(
  options: AnthropicStreamToChatOptions = {},
): AnthropicStreamToChatTranslator {
  return new AnthropicStreamToChatTranslator(options);
}

