import type {
  AnthropicMessageResponse,
  AnthropicStopReason,
  AnthropicToolUseBlock,
  ChatCompletionChoice,
  ChatCompletionResponse,
  ChatToolCall,
} from "../../contracts.js";
import { isRecord, expectString, expectNumber } from "../../shared.js";

interface AnthropicResponseTranslationOptions {
  model?: string;
}

function normalizeToolCall(toolCall: ChatToolCall, index: number): AnthropicToolUseBlock {
  if (!isRecord(toolCall)) {
    throw new Error(`tool_calls[${index}] must be an object.`);
  }

  const rawArguments = expectString(
    toolCall.function.arguments,
    `tool_calls[${index}].function.arguments`,
  );

  let parsedInput: unknown;
  try {
    parsedInput = JSON.parse(rawArguments);
  } catch (error) {
    throw new Error(
      `tool_calls[${index}].function.arguments must be valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (!isRecord(parsedInput)) {
    throw new Error(`tool_calls[${index}].function.arguments must decode to an object.`);
  }

  return {
    type: "tool_use",
    id: expectString(toolCall.id, `tool_calls[${index}].id`),
    name: expectString(toolCall.function.name, `tool_calls[${index}].function.name`),
    input: parsedInput,
  };
}

function mapFinishReason(finishReason: string | null): AnthropicStopReason | null {
  switch (finishReason) {
    case null:
      return null;
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
      return "tool_use";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

function normalizeChoice(choice: ChatCompletionChoice): {
  text: string;
  toolUses: AnthropicToolUseBlock[];
  stopReason: AnthropicStopReason | null;
} {
  if (!isRecord(choice)) {
    throw new Error("choices[0] must be an object.");
  }

  if (!isRecord(choice.message)) {
    throw new Error("choices[0].message must be an object.");
  }

  if (choice.message.role !== "assistant") {
    throw new Error('choices[0].message.role must be "assistant".');
  }

  const text =
    choice.message.content === null
      ? ""
      : expectString(choice.message.content, "choices[0].message.content");
  const toolUses = (choice.message.tool_calls ?? []).map((toolCall, index) =>
    normalizeToolCall(toolCall, index),
  );

  return {
    text,
    toolUses,
    stopReason: mapFinishReason(choice.finish_reason),
  };
}

export function translateChatCompletionResponseToAnthropic(
  response: ChatCompletionResponse,
  options: AnthropicResponseTranslationOptions = {},
): AnthropicMessageResponse {
  if (!isRecord(response)) {
    throw new Error("response must be an object.");
  }

  const id = expectString(response.id, "id");
  const model =
    options.model ?? expectString(response.model, "model");

  if (!Array.isArray(response.choices) || response.choices.length === 0) {
    throw new Error("choices must be a non-empty array.");
  }

  const normalizedChoice = normalizeChoice(response.choices[0]!);
  const content: AnthropicMessageResponse["content"] = [];

  if (normalizedChoice.text.length > 0) {
    content.push({
      type: "text",
      text: normalizedChoice.text,
    });
  }

  content.push(...normalizedChoice.toolUses);

  return {
    id,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: normalizedChoice.stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: response.usage
        ? expectNumber(response.usage.prompt_tokens, "usage.prompt_tokens")
        : 0,
      output_tokens: response.usage
        ? expectNumber(response.usage.completion_tokens, "usage.completion_tokens")
        : 0,
    },
  };
}

export function mapChatFinishReasonToAnthropic(
  finishReason: string | null,
): AnthropicStopReason | null {
  return mapFinishReason(finishReason);
}

// ---------------------------------------------------------------------------
// Reverse direction: Anthropic Messages response → Chat Completions response.
//
// This is the inverse of {@link translateChatCompletionResponseToAnthropic}
// (Task 5.1): an `anthropic-messages`-native upstream returns an
// `AnthropicMessageResponse`, and a `chat-completions` client surface needs it
// in Chat Completions shape. Best-effort field-level parity: text blocks are
// joined into `message.content`; `tool_use` blocks become `tool_calls[]` with
// `JSON.stringify(input)` as the arguments string (the forward direction
// `JSON.parse`s it back); `stop_reason` maps through the reverse finish-reason
// table.
// ---------------------------------------------------------------------------

/** Inverse of {@link mapFinishReason}: Anthropic stop_reason → CC finish_reason. */
export function mapAnthropicStopReasonToChat(
  stopReason: AnthropicStopReason | null,
): string | null {
  if (stopReason === null) {
    return null;
  }
  switch (stopReason) {
    case "end_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    case "stop_sequence":
      return "stop";
    case "pause_turn":
      // No exact CC equivalent; treat as a normal stop.
      return "stop";
    default:
      return "stop";
  }
}

/**
 * Translate an Anthropic Messages response into a Chat Completions response —
 * the inverse of {@link translateChatCompletionResponseToAnthropic}. Used when
 * an `anthropic-messages`-native upstream model answers a `chat-completions`
 * client surface request.
 */
export function translateAnthropicResponseToChatCompletion(
  response: AnthropicMessageResponse,
  options: AnthropicResponseTranslationOptions = {},
): ChatCompletionResponse {
  if (!isRecord(response)) {
    throw new Error("response must be an object.");
  }

  const id = expectString(response.id, "id");
  const model = options.model ?? expectString(response.model, "model");
  const contentBlocks = Array.isArray(response.content) ? response.content : [];

  let text = "";
  const toolCalls: ChatToolCall[] = [];
  for (const [index, block] of contentBlocks.entries()) {
    if (!isRecord(block)) {
      throw new Error(`content[${index}] must be an object.`);
    }
    if (block.type === "text") {
      const blockText = expectString(block.text, `content[${index}].text`);
      text = text.length > 0 ? `${text}\n${blockText}` : blockText;
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: expectString(block.id, `content[${index}].id`),
        type: "function",
        function: {
          name: expectString(block.name, `content[${index}].name`),
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const finishReason = mapAnthropicStopReasonToChat(
    (response.stop_reason ?? null) as AnthropicStopReason | null,
  );

  const usage = isRecord(response.usage)
    ? {
        prompt_tokens: expectNumber(response.usage.input_tokens, "usage.input_tokens"),
        completion_tokens: expectNumber(response.usage.output_tokens, "usage.output_tokens"),
        total_tokens:
          expectNumber(response.usage.input_tokens, "usage.input_tokens") +
          expectNumber(response.usage.output_tokens, "usage.output_tokens"),
      }
    : undefined;

  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text.length > 0 ? text : null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

