import type {
  AnthropicImageBlock,
  AnthropicImageSource,
  AnthropicMessage,
  AnthropicMessageBlock,
  AnthropicMessagesRequest,
  AnthropicTextBlock,
  AnthropicTool,
  AnthropicToolChoice,
  AnthropicToolResultBlock,
  ChatContentPart,
  ChatCompletionRequest,
  ChatImageUrlContentPart,
  ChatMessage,
  ChatTool,
  ChatToolChoice,
  ChatToolCall,
} from "../../contracts.js";
import { isRecord, expectString, expectNumber, expectBoolean, flattenChatMessageContentToText } from "../../shared.js";
import { TranslatorFieldError } from "../request.js";

function normalizeTextBlock(value: unknown, context: string): AnthropicTextBlock {
  if (!isRecord(value)) {
    throw new Error(`${context} must be an object.`);
  }

  if (value.type !== "text") {
    throw new Error(`${context}.type must be "text".`);
  }

  return {
    type: "text",
    text: expectString(value.text, `${context}.text`),
  };
}

function normalizeSystemPrompt(
  system: AnthropicMessagesRequest["system"],
): string | undefined {
  if (system === undefined) {
    return undefined;
  }

  if (typeof system === "string") {
    return system;
  }

  if (!Array.isArray(system)) {
    throw new Error("system must be a string or an array of text blocks.");
  }

  return system
    .map((block, index) => normalizeTextBlock(block, `system[${index}]`).text)
    .join("\n");
}

function normalizeTextBlocks(
  blocks: AnthropicTextBlock[],
  context: string,
): string {
  return blocks
    .map((block, index) => normalizeTextBlock(block, `${context}[${index}]`).text)
    .join("\n");
}

function normalizeToolResultContent(
  block: AnthropicToolResultBlock,
  context: string,
): string {
  if (block.content === undefined) {
    return "";
  }

  const text =
    typeof block.content === "string"
      ? block.content
      : normalizeTextBlocks(block.content, `${context}.content`);

  return text;
}

const SUPPORTED_IMAGE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

function normalizeImageSource(
  value: unknown,
  context: string,
): AnthropicImageSource {
  if (!isRecord(value)) {
    throw new Error(`${context} must be an object.`);
  }

  const sourceType = expectString(value.type, `${context}.type`);
  if (sourceType === "url") {
    const url = expectString(value.url, `${context}.url`);
    return { type: "url", url };
  }
  if (sourceType !== "base64") {
    throw new Error(
      `${context}.type must be "base64" or "url" (only base64-encoded or url image sources are supported).`,
    );
  }

  const mediaType = expectString(value.media_type, `${context}.media_type`);
  if (!SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaType)) {
    throw new Error(
      `${context}.media_type must be one of: ${[...SUPPORTED_IMAGE_MEDIA_TYPES].join(", ")}.`,
    );
  }

  const data = expectString(value.data, `${context}.data`);
  // Best-effort guard: base64 should not contain whitespace or non-base64 chars.
  if (!/^[A-Za-z0-9+/]+=*$/.test(data)) {
    throw new Error(
      `${context}.data must be a base64-encoded string.`,
    );
  }

  return { type: "base64", media_type: mediaType, data };
}

function normalizeImageBlock(
  value: Record<string, unknown>,
  context: string,
): AnthropicImageBlock {
  return {
    type: "image",
    source: normalizeImageSource(value.source, `${context}.source`),
  };
}

function toDataUrl(source: Extract<AnthropicImageSource, { type: "base64" }>): string {
  return `data:${source.media_type};base64,${source.data}`;
}

function normalizeContentBlock(
  value: unknown,
  context: string,
): AnthropicMessageBlock {
  if (!isRecord(value)) {
    throw new Error(`${context} must be an object.`);
  }

  const type = expectString(value.type, `${context}.type`);
  switch (type) {
    case "text":
      return {
        type: "text",
        text: expectString(value.text, `${context}.text`),
      };
    case "image":
      return normalizeImageBlock(value, context);
    case "tool_use": {
      const input = value.input;
      if (!isRecord(input)) {
        throw new Error(`${context}.input must be an object.`);
      }

      return {
        type: "tool_use",
        id: expectString(value.id, `${context}.id`),
        name: expectString(value.name, `${context}.name`),
        input,
      };
    }
    case "tool_result": {
      const normalized: AnthropicToolResultBlock = {
        type: "tool_result",
        tool_use_id: expectString(value.tool_use_id, `${context}.tool_use_id`),
      };

      if (value.content !== undefined) {
        normalized.content =
          typeof value.content === "string"
            ? value.content
            : normalizeToolResultContentArray(value.content, `${context}.content`);
      }

      if (value.is_error !== undefined) {
        normalized.is_error = expectBoolean(value.is_error, `${context}.is_error`);
      }

      return normalized;
    }
    default:
      throw new Error(
        `${context}.type must be one of: text, image, tool_use, tool_result.`,
      );
  }
}

function normalizeToolResultContentArray(
  value: unknown,
  context: string,
): AnthropicTextBlock[] {
  if (!Array.isArray(value)) {
    throw new Error(`${context} must be a string or an array of text blocks.`);
  }

  return value.map((block, index) => normalizeTextBlock(block, `${context}[${index}]`));
}

function normalizeMessageContent(
  content: AnthropicMessage["content"],
  context: string,
): AnthropicMessageBlock[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }

  if (!Array.isArray(content)) {
    throw new Error(`${context} must be a string or an array of content blocks.`);
  }

  return content.map((block, index) => normalizeContentBlock(block, `${context}[${index}]`));
}

function normalizeAssistantMessage(
  message: AnthropicMessage,
  context: string,
): ChatMessage {
  const blocks = normalizeMessageContent(message.content, `${context}.content`);
  const textParts: string[] = [];
  const toolCalls: ChatToolCall[] = [];

  for (const [index, block] of blocks.entries()) {
    switch (block.type) {
      case "text":
        textParts.push(block.text);
        break;
      case "tool_use":
        toolCalls.push({
          id: block.id,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input),
          },
        });
        break;
      case "tool_result":
        throw new Error(
          `${context}.content[${index}] tool_result blocks are not valid in assistant messages.`,
        );
      case "image":
        throw new Error(
          `${context}.content[${index}] image blocks are not valid in assistant messages.`,
        );
    }
  }

  const content = textParts.join("\n");
  return {
    role: "assistant",
    content: content.length > 0 ? content : null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

function normalizeSystemMessage(
  message: AnthropicMessage,
  context: string,
): ChatMessage {
  const blocks = normalizeMessageContent(message.content, `${context}.content`);
  const textParts: string[] = [];

  for (const [index, block] of blocks.entries()) {
    if (block.type !== "text") {
      throw new Error(
        `${context}.content[${index}] only text blocks are valid in system messages.`,
      );
    }

    textParts.push(block.text);
  }

  return {
    role: "system",
    content: textParts.join("\n"),
  };
}

function imageBlockToChatPart(block: AnthropicImageBlock): ChatImageUrlContentPart {
  // A `url` source round-trips to a CC image_url carrying the same URL; a
  // `base64` source is encoded as a data: URL.
  if (block.source.type === "url") {
    return {
      type: "image_url",
      image_url: { url: block.source.url },
    };
  }
  return {
    type: "image_url",
    image_url: { url: toDataUrl(block.source) },
  };
}

function normalizeUserMessage(
  message: AnthropicMessage,
  context: string,
): ChatMessage[] {
  const blocks = normalizeMessageContent(message.content, `${context}.content`);
  const translated: ChatMessage[] = [];
  // Buffered user content: parallel arrays so we can emit either a plain string
  // (text-only) or a full ChatContentPart[] when images are present.
  const textParts: string[] = [];
  const contentParts: ChatContentPart[] = [];
  let hasImages = false;

  const flushUser = () => {
    if (textParts.length === 0 && !hasImages) {
      return;
    }

    if (!hasImages) {
      translated.push({
        role: "user",
        content: textParts.join("\n"),
      });
    } else {
      // Finalize parts array, preserving order.
      translated.push({
        role: "user",
        content: [...contentParts],
      });
    }

    textParts.length = 0;
    contentParts.length = 0;
    hasImages = false;
  };

  for (const [index, block] of blocks.entries()) {
    switch (block.type) {
      case "text":
        textParts.push(block.text);
        contentParts.push({ type: "text", text: block.text });
        break;
      case "image":
        hasImages = true;
        contentParts.push(imageBlockToChatPart(block));
        break;
      case "tool_result":
        flushUser();
        translated.push({
          role: "tool",
          tool_call_id: block.tool_use_id,
          content: normalizeToolResultContent(block, `${context}.content[${index}]`),
        });
        break;
      case "tool_use":
        throw new Error(
          `${context}.content[${index}] tool_use blocks are not valid in user messages.`,
        );
    }
  }

  flushUser();
  return translated;
}

function normalizeMessages(messages: AnthropicMessagesRequest["messages"]): ChatMessage[] {
  if (!Array.isArray(messages)) {
    throw new Error("messages must be an array.");
  }

  const normalized: ChatMessage[] = [];

  for (const [index, message] of messages.entries()) {
    if (!isRecord(message)) {
      throw new Error(`messages[${index}] must be an object.`);
    }

    const role = expectString(message.role, `messages[${index}].role`);
    if (role === "user") {
      normalized.push(
        ...normalizeUserMessage(
          message as AnthropicMessage,
          `messages[${index}]`,
        ),
      );
      continue;
    }

    if (role === "assistant") {
      normalized.push(
        normalizeAssistantMessage(
          message as AnthropicMessage,
          `messages[${index}]`,
        ),
      );
      continue;
    }

    if (role === "system") {
      normalized.push(
        normalizeSystemMessage(
          message as AnthropicMessage,
          `messages[${index}]`,
        ),
      );
      continue;
    }

    throw new Error(`messages[${index}].role must be "user", "assistant", or "system".`);
  }

  return normalized;
}

function normalizeTools(tools: AnthropicMessagesRequest["tools"]): ChatTool[] | undefined {
  if (tools === undefined) {
    return undefined;
  }

  if (!Array.isArray(tools)) {
    throw new Error("tools must be an array.");
  }

  return tools.map((tool, index) => normalizeTool(tool, `tools[${index}]`));
}

function normalizeTool(value: AnthropicTool, context: string): ChatTool {
  if (!isRecord(value)) {
    throw new Error(`${context} must be an object.`);
  }

  const inputSchema = value.input_schema;
  if (inputSchema !== undefined && !isRecord(inputSchema)) {
    throw new Error(`${context}.input_schema must be an object.`);
  }

  const functionDefinition: ChatTool["function"] = {
    name: expectString(value.name, `${context}.name`),
  };

  if (value.description !== undefined) {
    functionDefinition.description = expectString(
      value.description,
      `${context}.description`,
    );
  }

  if (inputSchema !== undefined) {
    functionDefinition.parameters = inputSchema;
  }

  return {
    type: "function",
    function: functionDefinition,
  };
}

function normalizeToolChoice(
  toolChoice: AnthropicMessagesRequest["tool_choice"],
): ChatToolChoice | undefined {
  if (toolChoice === undefined) {
    return undefined;
  }

  if (toolChoice === "auto") {
    return "auto";
  }

  if (toolChoice === "none") {
    return "none";
  }

  if (toolChoice === "any") {
    return "required";
  }

  if (!isRecord(toolChoice)) {
    throw new Error("tool_choice must be a string or an object.");
  }

  if (toolChoice.type !== "tool") {
    throw new Error('tool_choice.type must be "tool".');
  }

  return {
    type: "function",
    function: {
      name: expectString(toolChoice.name, "tool_choice.name"),
    },
  };
}

function normalizeStopSequences(
  stopSequences: AnthropicMessagesRequest["stop_sequences"],
): string[] | undefined {
  if (stopSequences === undefined) {
    return undefined;
  }

  if (!Array.isArray(stopSequences)) {
    throw new Error("stop_sequences must be an array.");
  }

  return stopSequences.map((value, index) =>
    expectString(value, `stop_sequences[${index}]`),
  );
}

export function buildChatCompletionRequestFromAnthropic(
  request: AnthropicMessagesRequest,
): ChatCompletionRequest {
  if (!isRecord(request)) {
    throw new Error("request must be an object.");
  }

  const payload: ChatCompletionRequest = {
    model: expectString(request.model, "model"),
    messages: [],
  };

  const system = normalizeSystemPrompt(request.system);
  if (system !== undefined && system.length > 0) {
    payload.messages.push({
      role: "system",
      content: system,
    });
  }

  payload.messages.push(...normalizeMessages(request.messages));

  if (request.stream !== undefined) {
    payload.stream = expectBoolean(request.stream, "stream");
  }

  if (request.temperature !== undefined) {
    payload.temperature = expectNumber(request.temperature, "temperature");
  }

  if (request.top_p !== undefined) {
    payload.top_p = expectNumber(request.top_p, "top_p");
  }

  if (request.max_tokens !== undefined) {
    payload.max_completion_tokens = expectNumber(request.max_tokens, "max_tokens");
  }

  if (request.metadata !== undefined) {
    if (!isRecord(request.metadata)) {
      throw new Error("metadata must be an object.");
    }

    const normalizedMetadata: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(request.metadata)) {
      if (
        value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        normalizedMetadata[key] = value;
      }
    }

    if (Object.keys(normalizedMetadata).length > 0) {
      payload.metadata = normalizedMetadata;
    }

    const userId = request.metadata.user_id;
    if (typeof userId === "string" && userId.length > 0) {
      payload.user = userId;
    }
  }

  const tools = normalizeTools(request.tools);
  if (tools && tools.length > 0) {
    payload.tools = tools;
  }

  const toolChoice = normalizeToolChoice(request.tool_choice);
  if (toolChoice !== undefined) {
    payload.tool_choice = toolChoice;
  }

  const stop = normalizeStopSequences(request.stop_sequences);
  if (stop && stop.length > 0) {
    payload.stop = stop;
  }

  return payload;
}

function countStringTokens(value: string): number {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return 0;
  }

  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function countMessageTokens(message: AnthropicMessage): number {
  const blocks = normalizeMessageContent(message.content, "message.content");
  let total = 0;

  for (const block of blocks) {
    switch (block.type) {
      case "text":
        total += countStringTokens(block.text);
        break;
      case "image":
        // Rough estimate: count base64 characters scaled down. Real vision
        // token counts vary by resolution; this is intentionally conservative
        // so budgets don't silently overrun. A `url` source has no inline
        // payload to estimate (the provider fetches it); skip it.
        if (block.source.type === "base64") {
          total += Math.max(1, Math.ceil(block.source.data.length / 4));
        }
        break;
      case "tool_use":
        total += countStringTokens(block.name);
        total += countStringTokens(JSON.stringify(block.input));
        break;
      case "tool_result":
        total += countStringTokens(normalizeToolResultContent(block, "message.content"));
        break;
    }
  }

  return total;
}

export function estimateAnthropicInputTokens(
  request: AnthropicMessagesRequest,
): number {
  let total = 0;

  const system = normalizeSystemPrompt(request.system);
  if (system) {
    total += countStringTokens(system);
  }

  for (const [index, message] of request.messages.entries()) {
    total += countStringTokens(message.role);
    total += countMessageTokens(message);
    total += 4;
    if (index === request.messages.length - 1) {
      total += 2;
    }
  }

  for (const tool of request.tools ?? []) {
    total += countStringTokens(tool.name);
    total += countStringTokens(tool.description ?? "");
    if (tool.input_schema) {
      total += countStringTokens(JSON.stringify(tool.input_schema));
    }
  }

  return total;
}

// ---------------------------------------------------------------------------
// Reverse direction: Chat Completions request → Anthropic Messages request.
//
// This is the inverse of {@link buildChatCompletionRequestFromAnthropic} (Task
// 5.1): a `chat-completions` client surface calling an `anthropic-messages`-
// native upstream model translates the inbound Chat Completions request into
// the model's native Anthropic Messages wire format (NOT through the
// Chat-Completions pivot). The translation is best-effort field-level parity:
// `developer`/`system` roles collapse to the top-level `system` string (lossy
// — the forward direction already collapses them to a single `system` message);
// `tool`-role messages become `tool_result` blocks inside a following `user`
// message; image `image_url` content parts become Anthropic base64 image
// blocks (data-URL `data:<media>;base64,<data>` → `{type:"base64",media_type,data}`).
// ---------------------------------------------------------------------------

/** Map a CC tool-call finish/`tool_choice` to the Anthropic `tool_choice` value. */
function chatToolChoiceToAnthropic(toolChoice: ChatToolChoice): AnthropicToolChoice {
  if (toolChoice === "auto" || toolChoice === "none") {
    return toolChoice;
  }
  if (toolChoice === "required") {
    return "any";
  }
  // Object form: { type: "function", function: { name } } → { type: "tool", name }
  return { type: "tool", name: toolChoice.function.name };
}

/** Parse a `data:<media>;base64,<data>` URL into an Anthropic image source. */
function dataUrlToAnthropicImageSource(url: string, context: string): AnthropicImageSource {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(url);
  if (!match || match[1] === undefined || match[2] === undefined) {
    throw new Error(`${context} must be a data: URL of the form data:<media>;base64,<data>.`);
  }
  const mediaType = match[1];
  if (!mediaType || !SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaType)) {
    throw new Error(
      `${context} media type must be one of: ${[...SUPPORTED_IMAGE_MEDIA_TYPES].join(", ")}.`,
    );
  }
  return { type: "base64", media_type: mediaType, data: match[2] };
}

/** Convert a CC content part (text/image_url) into Anthropic message blocks. */
function chatContentPartToAnthropicBlocks(
  part: ChatContentPart,
  context: string,
): AnthropicMessageBlock[] {
  if (part.type === "text") {
    return part.text.length > 0 ? [{ type: "text", text: part.text }] : [];
  }
  // image_url → image block. Detect the URL scheme: a `data:` URL goes through
  // the base64 path; an `http(s)` URL passes through as a `url` source (the
  // upstream provider fetches it — the gateway does not dereference it).
  const url = part.image_url.url;
  if (url.startsWith("data:")) {
    return [{ type: "image", source: dataUrlToAnthropicImageSource(url, `${context}.image_url`) }];
  }
  if (url.startsWith("http://") || url.startsWith("https://")) {
    // Validate well-formedness; a malformed http(s) string is a 400, distinct
    // from an unsupported scheme.
    try {
      // `new URL` throws on malformed strings.
      void new URL(url);
    } catch {
      throw new TranslatorFieldError(
        "image_url",
        `${context}.image_url.url is not a well-formed URL.`,
      );
    }
    return [{ type: "image", source: { type: "url", url } }];
  }
  throw new TranslatorFieldError(
    "image_url",
    `${context}.image_url.url must be a data: URL or an http(s) URL.`,
  );
}

/**
 * Convert a CC message's content (string | ChatContentPart[] | null) into
 * Anthropic content blocks. Returns `[]` for null/empty content.
 */
function chatContentToAnthropicBlocks(
  content: ChatMessage["content"],
  context: string,
): AnthropicMessageBlock[] {
  if (content === null || content === undefined) {
    return [];
  }
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text", text: content }] : [];
  }
  const blocks: AnthropicMessageBlock[] = [];
  for (const [index, part] of content.entries()) {
    blocks.push(...chatContentPartToAnthropicBlocks(part, `${context}[${index}]`));
  }
  return blocks;
}

/**
 * Build an Anthropic Messages request from a Chat Completions request — the
 * inverse of {@link buildChatCompletionRequestFromAnthropic}. Used when a
 * `chat-completions` client surface targets an `anthropic-messages`-native
 * upstream model, translating through the model's native surface.
 *
 * `max_tokens` is REQUIRED by the Anthropic API. When the CC request does not
 * carry `max_completion_tokens`, a conservative default is applied so the
 * translated request is always acceptable upstream.
 */
export function buildAnthropicRequestFromChatCompletion(
  request: ChatCompletionRequest,
): AnthropicMessagesRequest {
  if (!isRecord(request)) {
    throw new Error("request must be an object.");
  }

  const messages: AnthropicMessage[] = [];
  let system: string | undefined;

  for (const [index, message] of request.messages.entries()) {
    const context = `messages[${index}]`;
    if (message.role === "system") {
      // System messages accumulate into the top-level `system` string (the
      // forward direction collapses both Anthropic `system` field and in-band
      // `system`-role messages into CC `system` messages; the reverse maps them
      // back to the top-level `system` field).
      const text = flattenChatMessageContentToText(message.content);
      if (text.length > 0) {
        system = system === undefined ? text : `${system}\n${text}`;
      }
      continue;
    }

    if (message.role === "tool") {
      // A CC `tool` message becomes a `tool_result` block. Anthropic requires
      // tool_result blocks to live inside a `user` message; if the previous
      // message is already a user message, append to it, otherwise start a new
      // user message carrying the block.
      const toolUseId = message.tool_call_id ?? "";
      const resultContent = flattenChatMessageContentToText(message.content);
      const toolResultBlock: AnthropicToolResultBlock = {
        type: "tool_result",
        tool_use_id: toolUseId,
        content: resultContent.length > 0 ? resultContent : "",
      };
      const previous = messages[messages.length - 1];
      if (previous && previous.role === "user" && Array.isArray(previous.content)) {
        previous.content.push(toolResultBlock);
      } else {
        messages.push({ role: "user", content: [toolResultBlock] });
      }
      continue;
    }

    if (message.role === "assistant") {
      const blocks: AnthropicMessageBlock[] = [];
      const textBlocks = chatContentToAnthropicBlocks(message.content, context);
      blocks.push(...textBlocks);
      if (message.tool_calls) {
        for (const toolCall of message.tool_calls) {
          let parsedInput: Record<string, unknown> = {};
          try {
            const decoded = JSON.parse(toolCall.function.arguments) as unknown;
            if (isRecord(decoded)) {
              parsedInput = decoded;
            }
          } catch {
            // Leave input as an empty object if the arguments are not valid JSON.
          }
          blocks.push({
            type: "tool_use",
            id: toolCall.id,
            name: toolCall.function.name,
            input: parsedInput,
          });
        }
      }
      messages.push({ role: "assistant", content: blocks.length > 0 ? blocks : "" });
      continue;
    }

    // user
    const blocks = chatContentToAnthropicBlocks(message.content, context);
    messages.push({ role: "user", content: blocks.length > 0 ? blocks : "" });
  }

  const payload: AnthropicMessagesRequest = {
    model: expectString(request.model, "model"),
    messages,
  };

  if (system !== undefined && system.length > 0) {
    payload.system = system;
  }

  if (request.stream !== undefined) {
    payload.stream = expectBoolean(request.stream, "stream");
  }
  if (request.temperature !== undefined) {
    payload.temperature = expectNumber(request.temperature, "temperature");
  }
  if (request.top_p !== undefined) {
    payload.top_p = expectNumber(request.top_p, "top_p");
  }

  // `max_tokens` is REQUIRED on the Anthropic API. Derive from the CC
  // `max_completion_tokens` when present, otherwise apply a conservative
  // default so the translated request is always acceptable upstream.
  if (request.max_completion_tokens !== undefined) {
    payload.max_tokens = expectNumber(request.max_completion_tokens, "max_completion_tokens");
  } else {
    payload.max_tokens = ANTHROPIC_DEFAULT_MAX_TOKENS;
  }

  if (request.metadata !== undefined) {
    if (!isRecord(request.metadata)) {
      throw new Error("metadata must be an object.");
    }
    const normalizedMetadata: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(request.metadata)) {
      normalizedMetadata[key] = value;
    }
    if (Object.keys(normalizedMetadata).length > 0) {
      payload.metadata = normalizedMetadata;
    }
  }

  if (request.user !== undefined && request.user.length > 0) {
    payload.metadata = { ...(payload.metadata ?? {}), user_id: request.user };
  }

  if (request.tools !== undefined && request.tools.length > 0) {
    payload.tools = request.tools.map((tool, index) => {
      const anthropicTool: AnthropicTool = {
        name: expectString(tool.function.name, `tools[${index}].function.name`),
      };
      if (tool.function.description !== undefined) {
        anthropicTool.description = expectString(tool.function.description, `tools[${index}].function.description`);
      }
      if (tool.function.parameters !== undefined) {
        if (!isRecord(tool.function.parameters)) {
          throw new Error(`tools[${index}].function.parameters must be an object.`);
        }
        anthropicTool.input_schema = tool.function.parameters;
      }
      return anthropicTool;
    });
  }

  if (request.tool_choice !== undefined) {
    payload.tool_choice = chatToolChoiceToAnthropic(request.tool_choice);
  }

  if (request.stop !== undefined && request.stop.length > 0) {
    payload.stop_sequences = request.stop;
  }

  return payload;
}

/** Default `max_tokens` when a CC request omits `max_completion_tokens`. */
const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096;

