import type {
  ChatCompletionChoice,
  ChatCompletionResponse,
  ChatCompletionUsage,
  ChatToolCall,
  ResponsesToolChoice,
} from "../contracts.js";
import { isRecord, expectString, expectNumber } from "../shared.js";
import {
  mapChatFinishReasonToResponsesStatus,
  mapResponsesStatusToChatFinishReason,
} from "./finish-reasons.js";

export interface ResponseTranslationOptions {
  temperature?: number;
  top_p?: number;
  model?: string;
  /** The client's requested `tool_choice`, threaded through for response fidelity. */
  tool_choice?: ResponsesToolChoice;
}

export interface ResponsesUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface ResponsesOutputTextContent {
  type: "output_text";
  text: string;
}

export interface ResponsesOutputMessage {
  id: string;
  type: "message";
  status: "in_progress" | "completed";
  role: "assistant";
  content: ResponsesOutputTextContent[];
}

export interface ResponsesFunctionCallOutput {
  id: string;
  type: "function_call";
  status: "in_progress" | "completed";
  call_id: string;
  name: string;
  arguments: string;
}

export type ResponsesOutputItem = ResponsesOutputMessage | ResponsesFunctionCallOutput;

export interface ResponsesError {
  type: string;
  message: string;
}

export interface ResponsesStyleResponse {
  id: string;
  object: "response";
  created_at: number;
  model: string;
  status: "in_progress" | "completed" | "failed" | "incomplete";
  output: ResponsesOutputItem[];
  output_text: string;
  parallel_tool_calls: boolean;
  tool_choice: ResponsesToolChoice;
  temperature?: number;
  top_p?: number;
  usage?: ResponsesUsage;
  error?: ResponsesError;
}

export function normalizeSamplingOptions(
  options: ResponseTranslationOptions,
): ResponseTranslationOptions {
  const normalized: ResponseTranslationOptions = {};

  if (options.temperature !== undefined) {
    normalized.temperature = expectNumber(options.temperature, "temperature");
  }

  if (options.top_p !== undefined) {
    normalized.top_p = expectNumber(options.top_p, "top_p");
  }

   if (options.model !== undefined) {
    normalized.model = expectString(options.model, "model");
  }

  return normalized;
}

export function translateChatCompletionUsage(
  usage: ChatCompletionUsage,
  context = "usage",
): ResponsesUsage {
  if (!isRecord(usage)) {
    throw new Error(`${context} must be an object.`);
  }

  return {
    input_tokens: expectNumber(usage.prompt_tokens, `${context}.prompt_tokens`),
    output_tokens: expectNumber(
      usage.completion_tokens,
      `${context}.completion_tokens`,
    ),
    total_tokens: expectNumber(usage.total_tokens, `${context}.total_tokens`),
  };
}

interface NormalizedChoice {
  text: string;
  toolCalls: ChatToolCall[];
  finishReason: string | null;
}

function normalizeChoice(choice: ChatCompletionChoice, index: number): NormalizedChoice {
  if (!isRecord(choice)) {
    throw new Error(`choices[${index}] must be an object.`);
  }

  const message = choice.message;
  if (!isRecord(message)) {
    throw new Error(`choices[${index}].message must be an object.`);
  }

  const role = expectString(message.role, `choices[${index}].message.role`);
  if (role !== "assistant") {
    throw new Error(`choices[${index}].message.role must be "assistant".`);
  }

  const text =
    message.content === null
      ? ""
      : expectString(message.content, `choices[${index}].message.content`);

  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls.filter((tc: unknown) => isRecord(tc))
    : [];

  return {
    text,
    toolCalls,
    finishReason: choice.finish_reason ?? null,
  };
}

export function normalizeAssistantTextsFromChoices(
  choices: ChatCompletionChoice[],
): string[] {
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("choices must be a non-empty array.");
  }

  return choices.map((choice, index) => normalizeChoice(choice, index).text);
}

export function buildResponseOutputMessage(
  responseId: string,
  text: string,
  index: number,
  status: ResponsesOutputMessage["status"],
): ResponsesOutputMessage {
  return {
    id: `${responseId}:output:${index}`,
    type: "message",
    status,
    role: "assistant",
    content: [{ type: "output_text", text }],
  };
}

export function buildResponseFunctionCall(
  responseId: string,
  toolCall: ChatToolCall,
  index: number,
  status: ResponsesFunctionCallOutput["status"],
): ResponsesFunctionCallOutput {
  return {
    id: `${responseId}:output:${index}`,
    type: "function_call",
    status,
    call_id: toolCall.id,
    name: toolCall.function.name,
    arguments: toolCall.function.arguments,
  };
}

function buildOutputItemsFromChoice(
  responseId: string,
  choice: NormalizedChoice,
  startIndex: number,
): ResponsesOutputItem[] {
  const items: ResponsesOutputItem[] = [];
  let outputIndex = startIndex;

  // If there's text content, add a message output item
  if (choice.text.length > 0) {
    items.push(buildResponseOutputMessage(responseId, choice.text, outputIndex, "completed"));
    outputIndex++;
  }

  // Add function_call output items for each tool call
  for (const toolCall of choice.toolCalls) {
    items.push(buildResponseFunctionCall(responseId, toolCall, outputIndex, "completed"));
    outputIndex++;
  }

  // If no text and no tool calls, emit an empty message
  if (items.length === 0) {
    items.push(buildResponseOutputMessage(responseId, "", outputIndex, "completed"));
  }

  return items;
}

export function translateChatCompletionResponse(
  response: ChatCompletionResponse,
  options: ResponseTranslationOptions = {},
): ResponsesStyleResponse {
  if (!isRecord(response)) {
    throw new Error("response must be an object.");
  }

  const id = expectString(response.id, "id");
  const createdAt = expectNumber(response.created, "created");
  const normalizedOptions = normalizeSamplingOptions(options);
  const model = normalizedOptions.model ?? expectString(response.model, "model");

  if (!Array.isArray(response.choices) || response.choices.length === 0) {
    throw new Error("choices must be a non-empty array.");
  }

  const normalizedChoices = response.choices.map((choice, index) =>
    normalizeChoice(choice, index),
  );

  const output: ResponsesOutputItem[] = [];
  const textParts: string[] = [];
  let hasToolCalls = false;
  let outputIndex = 0;

  for (const choice of normalizedChoices) {
    const items = buildOutputItemsFromChoice(id, choice, outputIndex);
    output.push(...items);
    outputIndex += items.length;

    if (choice.text.length > 0) {
      textParts.push(choice.text);
    }

    if (choice.toolCalls.length > 0) {
      hasToolCalls = true;
    }
  }

  // Derive the overall response status from the mapped finish reason of each
  // choice: if any choice's mapped status is `incomplete`, the response is
  // `incomplete`; otherwise `completed`. (`length` / `content_filter` /
  // `stop_sequence` all map to `incomplete`.)
  let responseStatus: ResponsesStyleResponse["status"] = "completed";
  for (const choice of normalizedChoices) {
    if (mapChatFinishReasonToResponsesStatus(choice.finishReason) === "incomplete") {
      responseStatus = "incomplete";
      break;
    }
  }

  const translated: ResponsesStyleResponse = {
    id,
    object: "response",
    created_at: createdAt,
    model,
    status: responseStatus,
    output,
    output_text: textParts.filter((text) => text.length > 0).join("\n\n"),
    parallel_tool_calls: hasToolCalls,
    tool_choice: options.tool_choice ?? (hasToolCalls ? "auto" : "none"),
  };

  if (normalizedOptions.temperature !== undefined) {
    translated.temperature = normalizedOptions.temperature;
  }

  if (normalizedOptions.top_p !== undefined) {
    translated.top_p = normalizedOptions.top_p;
  }

  if (response.usage !== undefined && response.usage !== null) {
    translated.usage = translateChatCompletionUsage(response.usage);
  }

  return translated;
}

// ---------------------------------------------------------------------------
// Reverse direction: Responses API response → Chat Completions response.
//
// This is the inverse of {@link translateChatCompletionResponse} (Task 5.2): a
// `responses`-native upstream returns a `ResponsesStyleResponse`, and a
// `chat-completions` client surface needs it in Chat Completions shape.
// Best-effort field-level parity: `output[]` message items → a single choice
// whose `message.content` joins the `output_text` blocks; `function_call` items
// → `message.tool_calls[]`; `usage` input/output → prompt/completion. The
// forward direction flattens all choices' text into `output_text` joined by
// `\n\n`, so the reverse produces a single choice.
// ---------------------------------------------------------------------------

/**
 * Translate a Responses API response into a Chat Completions response — the
 * inverse of {@link translateChatCompletionResponse}. Used when a
 * `responses`-native upstream model answers a `chat-completions` client
 * surface request.
 */
export function translateResponsesResponseToChatCompletion(
  response: ResponsesStyleResponse,
  options: ResponseTranslationOptions = {},
): ChatCompletionResponse {
  if (!isRecord(response)) {
    throw new Error("response must be an object.");
  }

  const id = expectString(response.id, "id");
  const createdAt = expectNumber(response.created_at, "created_at");
  const normalizedOptions = normalizeSamplingOptions(options);
  const model = normalizedOptions.model ?? expectString(response.model, "model");
  const outputItems = Array.isArray(response.output) ? response.output : [];

  let text = "";
  const toolCalls: ChatToolCall[] = [];
  for (const [index, item] of outputItems.entries()) {
    if (!isRecord(item)) {
      throw new Error(`output[${index}] must be an object.`);
    }
    if (item.type === "message") {
      const content = Array.isArray(item.content) ? item.content : [];
      for (const [blockIndex, block] of content.entries()) {
        if (!isRecord(block)) {
          throw new Error(`output[${index}].content[${blockIndex}] must be an object.`);
        }
        if (block.type === "output_text") {
          const blockText = expectString(block.text, `output[${index}].content[${blockIndex}].text`);
          text = text.length > 0 ? `${text}\n${blockText}` : blockText;
        }
      }
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: expectString(item.call_id, `output[${index}].call_id`),
        type: "function",
        function: {
          name: expectString(item.name, `output[${index}].name`),
          arguments: expectString(item.arguments, `output[${index}].arguments`),
        },
      });
    }
  }

  // Derive finish_reason from the Responses status via the reverse enumeration.
  // The map already preserves `tool_calls` when tool calls are present, so the
  // override is folded in. A failed Responses response surfaces as a CC "stop"
  // (the error envelope is not representable in a ChatCompletionResponse body).
  const finishReason = mapResponsesStatusToChatFinishReason(
    response.status,
    toolCalls.length > 0,
  );

  const usage = isRecord(response.usage)
    ? {
        prompt_tokens: expectNumber(response.usage.input_tokens, "usage.input_tokens"),
        completion_tokens: expectNumber(response.usage.output_tokens, "usage.output_tokens"),
        total_tokens: expectNumber(response.usage.total_tokens ?? 0, "usage.total_tokens"),
      }
    : undefined;

  return {
    id,
    object: "chat.completion",
    created: createdAt,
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

