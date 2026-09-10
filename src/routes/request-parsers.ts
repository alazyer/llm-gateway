/**
 * Request parsers, zod schemas, predicates, and type guards for the three
 * inference surfaces (Responses, Anthropic Messages, Chat Completions).
 *
 * Mechanically extracted verbatim from `responses.ts` — no logic change. Each
 * symbol is identical to its former inline version. The parsers depend on the
 * pipeline's array-accepting `isRecordOrArray` variant (see `request-pipeline.ts`)
 * and on `TranslationOptions` / `normalizeOptionalString` from the pipeline
 * module; the import direction is one-way (parsers → pipeline-types), so there
 * is no cycle.
 */

import type { FastifyRequest } from "fastify";
import { z } from "zod";

import type {
  AnthropicMessagesRequest,
  ChatCompletionRequest,
  ResponseInput,
  ResponseInputItem,
  ResponseMessageItem,
  ResponseRequest,
  ResponsesToolChoice,
} from "../contracts.js";
import { RouteError } from "../errors.js";
import { TranslatorFieldError } from "../translation/request.js";
import {
  isRecordOrArray,
  normalizeOptionalString,
  type TranslationOptions,
} from "./request-pipeline.js";
import { formatZodError } from "./zod-error.js";

const metadataValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const requestBodySchema = z
  .object({
    model: z.string().optional(),
    input: z.unknown().optional(),
    instructions: z.string().optional(),
    stream: z.boolean().optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    max_output_tokens: z.number().int().positive().optional(),
    metadata: z.record(z.string(), metadataValueSchema).optional(),
    user: z.string().optional(),
    tools: z.array(z.unknown()).optional(),
    tool_choice: z.unknown().optional(),
    reasoning: z.unknown().optional(),
    include: z.array(z.string()).optional(),
    store: z.boolean().optional(),
  })
  .passthrough();

const anthropicMessagesBodySchema = z
  .object({
    model: z.string().optional(),
    messages: z.array(z.unknown()).min(1),
    system: z.union([z.string(), z.array(z.unknown())]).optional(),
    max_tokens: z.number().int().positive().optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    stream: z.boolean().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    tools: z.array(z.unknown()).optional(),
    tool_choice: z.unknown().optional(),
    stop_sequences: z.array(z.string()).optional(),
  })
  .passthrough();

const chatCompletionsBodySchema = z
  .object({
    model: z.string().optional(),
    messages: z.array(z.unknown()).min(1),
    stream: z.boolean().optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    max_completion_tokens: z.number().int().positive().optional(),
    user: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    stop: z.array(z.string()).optional(),
    tools: z.array(z.unknown()).optional(),
    tool_choice: z.unknown().optional(),
    parallel_tool_calls: z.boolean().optional(),
  })
  .passthrough();

type ParsedResponseRequest = Omit<ResponseRequest, "model"> & { model?: string };
type ParsedAnthropicMessagesRequest = Omit<AnthropicMessagesRequest, "model"> & {
  model?: string;
};
type ParsedChatCompletionsRequest = Omit<ChatCompletionRequest, "model"> & {
  model?: string;
};

function parseResponseRequest(body: unknown): ParsedResponseRequest {
  const parsed = requestBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new RouteError(400, formatZodError(parsed.error));
  }

  const normalized: ParsedResponseRequest = {};

  const model = normalizeOptionalString(parsed.data.model);
  if (model) {
    normalized.model = model;
  }

  const instructions = normalizeOptionalString(parsed.data.instructions);
  if (instructions) {
    normalized.instructions = instructions;
  }

  if (parsed.data.input !== undefined) {
    if (!isResponseInput(parsed.data.input)) {
      throw new RouteError(
        400,
        "Request body input must be a string, a message object, or an array of message objects.",
      );
    }
    normalized.input = parsed.data.input;
  }

  if (!hasUsableInput(normalized.input, normalized.instructions)) {
    throw new RouteError(
      400,
      "Request body must include usable input or non-empty instructions.",
    );
  }

  if (parsed.data.stream !== undefined) {
    normalized.stream = parsed.data.stream;
  }
  if (parsed.data.temperature !== undefined) {
    normalized.temperature = parsed.data.temperature;
  }
  if (parsed.data.top_p !== undefined) {
    normalized.top_p = parsed.data.top_p;
  }
  if (parsed.data.max_output_tokens !== undefined) {
    normalized.max_output_tokens = parsed.data.max_output_tokens;
  }
  if (parsed.data.metadata !== undefined) {
    normalized.metadata = parsed.data.metadata;
  }

  const user = normalizeOptionalString(parsed.data.user);
  if (user) {
    normalized.user = user;
  }

  if (parsed.data.tools !== undefined) {
    // Only pass through function-type tools; other tool types (e.g.
    // computer_preview, text_editor) are Responses API-specific and not
    // understood by the upstream Chat Completions API.
    const functionTools = parsed.data.tools.filter(isResponsesTool);
    if (functionTools.length > 0) {
      normalized.tools = functionTools;
    }
  }

  if (parsed.data.tool_choice !== undefined) {
    // Only pass through tool_choice values the Chat Completions API understands
    const tc = parsed.data.tool_choice;
    if (
      tc === "auto" ||
      tc === "none" ||
      tc === "required" ||
      (isRecordOrArray(tc) && tc.type === "function" && typeof tc.name === "string")
    ) {
      normalized.tool_choice = tc as import("../contracts.js").ResponsesToolChoice;
    }
  }

  // Responses-only fields with no pivot equivalent (reasoning / include / store).
  // These are not Chat Completions fields — they reach buildChatCompletionRequest
  // so the translator can reject (400) or log+drop them per target surface, per
  // the translation-fidelity spec. They are intentionally NOT forwarded upstream.
  if (parsed.data.reasoning !== undefined) {
    const reasoning: ResponseRequest["reasoning"] = isRecordOrArray(parsed.data.reasoning)
      ? { ...parsed.data.reasoning }
      : {};
    normalized.reasoning = reasoning;
  }
  if (parsed.data.include !== undefined) {
    normalized.include = parsed.data.include;
  }
  if (parsed.data.store !== undefined) {
    normalized.store = parsed.data.store;
  }

  return normalized;
}

function parseAnthropicMessagesRequest(body: unknown): ParsedAnthropicMessagesRequest {
  const parsed = anthropicMessagesBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new RouteError(400, formatZodError(parsed.error));
  }

  const normalized: ParsedAnthropicMessagesRequest = {
    ...(parsed.data as Omit<AnthropicMessagesRequest, "model">),
  };

  const model = normalizeOptionalString(parsed.data.model);
  if (model) {
    normalized.model = model;
  }

  return normalized;
}

function parseChatCompletionsRequest(body: unknown): ParsedChatCompletionsRequest {
  const parsed = chatCompletionsBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new RouteError(400, formatZodError(parsed.error));
  }

  const normalized: ParsedChatCompletionsRequest = {
    ...(parsed.data as Omit<ChatCompletionRequest, "model">),
  };

  const model = normalizeOptionalString(parsed.data.model);
  if (model) {
    normalized.model = model;
  }

  return normalized;
}

/**
 * Run a Responses→CC pivot request builder and convert a thrown
 * {@link TranslatorFieldError} (a Responses-only field with no pivot equivalent
 * on the target surface, e.g. `reasoning`/`include`) into a 400 {@link RouteError}
 * whose `details.field` identifies the unsupported field — mirroring the existing
 * throw→RouteError wrapper around the Anthropic request translator. Other errors
 * propagate unchanged.
 */
function wrapFieldErrors<T>(build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof TranslatorFieldError) {
      throw new RouteError(400, error.message, { field: error.field });
    }
    throw error;
  }
}

function buildTranslationOptions(
  request: ParsedResponseRequest,
  publicModel: string,
  log?: { warn(context: unknown, message?: string): void },
): TranslationOptions {
  const options: TranslationOptions = {
    model: publicModel,
    ...(log !== undefined ? { log } : {}),
  };

  if (request.temperature !== undefined) {
    options.temperature = request.temperature;
  }

  if (request.top_p !== undefined) {
    options.top_p = request.top_p;
  }

  // Thread the client's requested tool_choice through to the response
  // translator for fidelity (replaces the hardcoded "auto"/"none"). The value
  // is validated into a ResponsesToolChoice at parse time (see
  // parseResponseRequest), so the cast is sound. The `as ResponsesToolChoice`
  // is required because ParsedResponseRequest types tool_choice loosely.
  if (request.tool_choice !== undefined) {
    options.tool_choice = request.tool_choice as ResponsesToolChoice;
  }

  return options;
}

function hasUsableInput(
  input: ParsedResponseRequest["input"] | undefined,
  instructions: string | undefined,
): boolean {
  if (instructions && instructions.trim().length > 0) {
    return true;
  }

  if (input === undefined) {
    return false;
  }

  if (typeof input === "string") {
    return input.trim().length > 0;
  }

  if (Array.isArray(input)) {
    return input.some(hasUsableInputItemContent);
  }

  return hasUsableInputItemContent(input);
}

function hasUsableInputItemContent(item: ResponseInputItem): boolean {
  if (item.type === "function_call" || item.type === "function_call_output") {
    return true;
  }

  return hasUsableMessageContent(item);
}

function hasUsableMessageContent(message: ResponseMessageItem): boolean {
  if (typeof message.content === "string") {
    return message.content.trim().length > 0;
  }

  return message.content.some((part) => {
    if (part.type === "input_image") {
      return true;
    }
    return part.text.trim().length > 0;
  });
}

function hasAnthropicVersionHeader(
  request: Pick<FastifyRequest, "headers">,
): boolean {
  const header = request.headers["anthropic-version"];
  return typeof header === "string" && header.trim().length > 0;
}

function getStatusFilter(request: FastifyRequest): string | undefined {
  const query = request.query;
  if (!isRecordOrArray(query) || typeof query.status !== "string") {
    return undefined;
  }

  return normalizeOptionalString(query.status);
}

function isResponseInput(value: unknown): value is ResponseInput {
  return (
    typeof value === "string" ||
    isResponseInputItem(value) ||
    (Array.isArray(value) && value.every(isResponseInputItem))
  );
}

function isResponseInputItem(value: unknown): value is ResponseInputItem {
  if (!isRecordOrArray(value)) {
    return false;
  }

  if (value.type === "function_call") {
    return (
      typeof value.call_id === "string" &&
      typeof value.name === "string" &&
      typeof value.arguments === "string"
    );
  }

  if (value.type === "function_call_output") {
    return (
      typeof value.call_id === "string" &&
      typeof value.output === "string"
    );
  }

  return isResponseMessageItem(value);
}

function isResponseMessageItem(value: unknown): value is ResponseMessageItem {
  if (!isRecordOrArray(value)) {
    return false;
  }

  if (value.type !== "message") {
    return false;
  }

  if (!isResponseRole(value.role)) {
    return false;
  }

  if (typeof value.content === "string") {
    return true;
  }

  return Array.isArray(value.content) && value.content.every(isResponseContentPart);
}

function isResponsesTool(value: unknown): value is import("../contracts.js").ResponsesTool {
  return (
    isRecordOrArray(value) &&
    value.type === "function" &&
    typeof value.name === "string" &&
    (value.description === undefined || typeof value.description === "string") &&
    (value.parameters === undefined || isRecordOrArray(value.parameters))
  );
}

function isResponseContentPart(
  value: unknown,
): value is ResponseMessageItem["content"] extends infer Content
  ? Content extends Array<infer Item>
    ? Item
    : never
  : never {
  if (!isRecordOrArray(value) || typeof value.type !== "string") {
    return false;
  }
  if (value.type === "input_text" || value.type === "output_text") {
    return typeof value.text === "string";
  }
  if (value.type === "input_image") {
    // Accept either {image_url: "<data-or-http-url>"} (Beacon-flavored) or
    // {image_url: {url: string, detail?: "auto"|"low"|"high"}} (OpenAI-standard).
    if (typeof value.image_url === "string") {
      return value.image_url.length > 0;
    }
    if (isRecordOrArray(value.image_url)) {
      return (
        typeof value.image_url.url === "string" &&
        value.image_url.url.length > 0 &&
        (value.image_url.detail === undefined ||
          value.image_url.detail === "auto" ||
          value.image_url.detail === "low" ||
          value.image_url.detail === "high")
      );
    }
    return false;
  }
  return false;
}

function isResponseRole(value: unknown): value is ResponseMessageItem["role"] {
  return (
    value === "user" ||
    value === "assistant" ||
    value === "system" ||
    value === "developer"
  );
}

export {
  hasAnthropicVersionHeader,
  getStatusFilter,
  hasUsableInput,
  hasUsableInputItemContent,
  hasUsableMessageContent,
  buildTranslationOptions,
  wrapFieldErrors,
  parseResponseRequest,
  parseAnthropicMessagesRequest,
  parseChatCompletionsRequest,
  isResponseInput,
  isResponseInputItem,
  isResponseMessageItem,
  isResponsesTool,
  isResponseContentPart,
  isResponseRole,
};
export { formatZodError } from "./zod-error.js";
export type {
  ParsedResponseRequest,
  ParsedAnthropicMessagesRequest,
  ParsedChatCompletionsRequest,
};
