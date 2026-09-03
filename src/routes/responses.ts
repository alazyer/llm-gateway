import { Readable } from "node:stream";

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import type {
  AnthropicMessageResponse,
  AnthropicMessagesRequest,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ModelChainConfig,
  ResponseInput,
  ResponseInputItem,
  ResponseMessageItem,
  ResponseRequest,
  ResponsesToolChoice,
} from "../contracts.js";
import type { AppConfig, GatewayModelConfig } from "../config.js";
import type {
  CopilotProxyConnectionRegistry,
  CopilotProxyRequestHandle,
  RegisteredCopilotProxyModel,
} from "../copilot-proxy/registry.js";
import {
  buildAnthropicRequestFromChatCompletion,
  buildChatCompletionRequestFromAnthropic,
  estimateAnthropicInputTokens,
} from "../translation/anthropic/request.js";
import {
  translateAnthropicResponseToChatCompletion,
  translateChatCompletionResponseToAnthropic,
} from "../translation/anthropic/response.js";
import {
  createAnthropicMessageResponseStream,
  createAnthropicMessageStreamTranslator,
  createChatCompletionFromAnthropicStreamTranslator,
} from "../translation/anthropic/stream.js";
import { buildChatCompletionRequest, buildResponsesRequestFromChatCompletion, TranslatorFieldError } from "../translation/request.js";
import {
  translateChatCompletionResponse,
  translateResponsesResponseToChatCompletion,
  type ResponsesStyleResponse,
} from "../translation/response.js";
import {
  createChatCompletionFromResponsesStreamTranslator,
  createChatCompletionStreamTranslator,
} from "../translation/stream.js";
import {
  ChatCompletionsClient,
  type PerRequestOptions,
} from "../upstream/chat-completions-client.js";
import { MessagesClient } from "../upstream/messages-client.js";
import { ResponsesClient } from "../upstream/responses-client.js";
import type { UpstreamTransport } from "../upstream/transport.js";
import { setSseHeaders } from "../shared.js";
import { sendRouteError } from "./error-senders.js";
import {
  createRequestPipeline,
  createCopilotChatCompletionStream,
  readableStreamToAsyncIterable,
  handleResponsesUnknownFields,
  isRecord,
  normalizeOptionalString,
  resolveModel,
  ensureModelRuntimeReady,
  isChainDescriptor,
  type Surface,
  type TranslationOptions,
  type UnknownFieldCounters,
} from "./request-pipeline.js";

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

interface ModelRecord {
  id: string;
  display_name: string;
  object: "model";
  created: number;
  owned_by: string;
  permission: [];
  root: string;
  parent: null;
  capabilities: {
    input_modalities: Array<"text" | "image" | "audio" | "video">;
    output_modalities: Array<"text" | "image">;
    supports_responses_api: true;
    supports_streaming: boolean;
    supports_system_messages: true;
    supports_model_messages: true;
    supports_personality: true;
    supports_tool_calls: boolean;
    supports_parallel_tool_calls: boolean;
  };
  personality: "default";
  model_messages: [
    {
      role: "system";
      content: string;
    },
  ];
  base_instructions: string;
  status?: string;
  status_reason?: string | null;
  source?: string;
  active_models?: number;
  total_models?: number;
}

interface AnthropicModelRecord {
  id: string;
  type: "model";
  display_name: string;
  created_at: string;
  status?: string;
  status_reason?: string | null;
  source?: string;
  active_models?: number;
  total_models?: number;
}

interface ResponsesRoutesOptions {
  config: AppConfig;
  client?: UpstreamTransport<unknown, unknown>;
  fetchFn?: typeof fetch;
  copilotProxyRegistry?: CopilotProxyConnectionRegistry;
  allowedPrefixes?: readonly string[];
}

type ParsedResponseRequest = Omit<ResponseRequest, "model"> & { model?: string };
type ParsedAnthropicMessagesRequest = Omit<AnthropicMessagesRequest, "model"> & {
  model?: string;
};
type ParsedChatCompletionsRequest = Omit<ChatCompletionRequest, "model"> & {
  model?: string;
};

// `RouteError` (and its `GatewayError` base) live in the shared `src/errors.ts`
// module and are re-exported here for backward compatibility. The class is no
// longer defined locally; see `src/errors.ts`.
export { RouteError, GatewayError } from "../errors.js";
import { RouteError } from "../errors.js";

/**
 * Intersect a chain's per-member modality lists: a modality is advertised only
 * when every member declares it. `text` is always present (every model accepts
 * text). Preserves the first member's declared order for stable output.
 */
function intersectChainModalities<T extends string>(memberLists: readonly (readonly T[])[]): T[] {
  if (memberLists.length === 0) {
    return ["text" as unknown as T];
  }
  const first = memberLists[0]!;
  const rest = memberLists.slice(1);
  const result: T[] = [];
  for (const modality of first) {
    if (result.includes(modality)) continue;
    if (rest.every((list) => list.includes(modality))) {
      result.push(modality);
    }
  }
  if (!result.includes("text" as unknown as T)) {
    result.unshift("text" as unknown as T);
  }
  return result;
}

function createModelRecord(model: GatewayModelConfig): ModelRecord {
  const baseInstructions =
    "You are a helpful AI assistant. Follow developer and user instructions, keep responses accurate, and prefer concise plain-text output unless the caller asks for a specific format.";

  const record: ModelRecord = {
    id: model.name,
    display_name: model.name,
    object: "model",
    created: model.created,
    owned_by: model.ownedBy,
    permission: [],
    root: model.name,
    parent: null,
    capabilities: {
      input_modalities: [...model.inputModalities],
      output_modalities: [...model.outputModalities],
      supports_responses_api: true,
      supports_streaming: model.supportsStreaming,
      supports_system_messages: true,
      supports_model_messages: true,
      supports_personality: true,
      supports_tool_calls: model.supportsTools,
      supports_parallel_tool_calls: model.supportsTools,
    },
    personality: "default",
    model_messages: [
      {
        role: "system",
        content: baseInstructions,
      },
    ],
    base_instructions: baseInstructions,
  };

  record.status = model.status ?? "active";
  record.status_reason = model.statusReason ?? null;
  record.source = "static";

  return record;
}

function createCopilotModelRecord(model: RegisteredCopilotProxyModel): ModelRecord {
  const baseInstructions =
    "You are a helpful AI assistant. Follow developer and user instructions, keep responses accurate, and prefer concise plain-text output unless the caller asks for a specific format.";

  return {
    id: model.id,
    display_name: model.name,
    object: "model",
    created: model.created,
    owned_by: "github-copilot",
    permission: [],
    root: model.id,
    parent: null,
    capabilities: {
      // Copilot proxy registrations do not declare non-text modalities today;
      // `persistRegistration` stores `input_modalities='text'` for every model.
      // Lift this to the registration capability shape when extensions declare it.
      input_modalities: ["text"],
      output_modalities: ["text"],
      supports_responses_api: true,
      supports_streaming: model.capabilities.supports_streaming,
      supports_system_messages: true,
      supports_model_messages: true,
      supports_personality: true,
      supports_tool_calls: model.capabilities.supports_tools,
      supports_parallel_tool_calls: model.capabilities.supports_tools,
    },
    personality: "default",
    model_messages: [
      {
        role: "system",
        content: baseInstructions,
      },
    ],
    base_instructions: baseInstructions,
    status: "active",
    status_reason: "Registered by VS Code Copilot proxy extension.",
    source: "copilot-proxy",
  };
}

function createChainModelRecord(chain: ModelChainConfig): ModelRecord {
  const baseInstructions =
    "You are a helpful AI assistant. Follow developer and user instructions, keep responses accurate, and prefer concise plain-text output unless the caller asks for a specific format.";

  return {
    id: `chain-${chain.name}`,
    display_name: `chain-${chain.name}`,
    object: "model",
    created: chain.statusChangedAt ?? Math.floor(Date.now() / 1000),
    owned_by: "llm-gateway-chain",
    permission: [],
    root: `chain-${chain.name}`,
    parent: null,
    capabilities: {
      // A chain advertises a modality only when ALL members support it — a
      // blind fallback would silently drop the content mid-request at whichever
      // member can't handle it. Stricter than the `some()` derivation used for
      // streaming/tools on purpose. `text` is always present (every model does).
      input_modalities: intersectChainModalities(chain.models.map((entry) => entry.modelConfig.inputModalities)),
      output_modalities: intersectChainModalities(chain.models.map((entry) => entry.modelConfig.outputModalities)),
      supports_responses_api: true,
      supports_streaming: chain.models.some((entry) => entry.modelConfig.supportsStreaming),
      supports_system_messages: true,
      supports_model_messages: true,
      supports_personality: true,
      supports_tool_calls: chain.models.some((entry) => entry.modelConfig.supportsTools),
      supports_parallel_tool_calls: chain.models.some((entry) => entry.modelConfig.supportsTools),
    },
    personality: "default",
    model_messages: [
      {
        role: "system",
        content: baseInstructions,
      },
    ],
    base_instructions: baseInstructions,
    status: chain.status,
    status_reason: chain.statusReason,
    source: "chain",
    active_models: chain.activeModels,
    total_models: chain.totalModels,
  };
}

function getAllModelRecords(options: ResponsesRoutesOptions): ModelRecord[] {
  const staticModels = options.config.models.map((model) => createModelRecord(model));
  const chainModels = (options.config.modelChains ?? []).map((chain) => createChainModelRecord(chain));
  const copilotModels = options.copilotProxyRegistry?.listModels().map((model) => createCopilotModelRecord(model)) ?? [];

  return [...staticModels, ...chainModels, ...copilotModels];
}

function filterModelRecords<T extends { status?: string }>(records: T[], status?: string): T[] {
  if (!status) {
    return records;
  }

  return records.filter((record) => (record.status ?? "active") === status);
}

function createModelsList(
  options: ResponsesRoutesOptions,
  status?: string,
): { object: "list"; data: ModelRecord[] } {
  return {
    object: "list",
    data: filterModelRecords(getAllModelRecords(options), status),
  };
}

function createAnthropicModelRecord(model: GatewayModelConfig): AnthropicModelRecord {
  const record: AnthropicModelRecord = {
    id: model.name,
    type: "model",
    display_name: model.name,
    created_at: new Date(model.created * 1_000).toISOString(),
  };

  record.status = model.status ?? "active";
  record.status_reason = model.statusReason ?? null;
  record.source = "static";

  return record;
}

function createAnthropicCopilotModelRecord(model: RegisteredCopilotProxyModel): AnthropicModelRecord {
  return {
    id: model.id,
    type: "model",
    display_name: model.name,
    created_at: new Date(model.created * 1_000).toISOString(),
    status: "active",
    status_reason: "Registered by VS Code Copilot proxy extension.",
    source: "copilot-proxy",
  };
}

function createAnthropicChainModelRecord(chain: ModelChainConfig): AnthropicModelRecord {
  return {
    id: `chain-${chain.name}`,
    type: "model",
    display_name: `chain-${chain.name}`,
    created_at: new Date((chain.statusChangedAt ?? Math.floor(Date.now() / 1000)) * 1_000).toISOString(),
    status: chain.status,
    status_reason: chain.statusReason,
    source: "chain",
    active_models: chain.activeModels,
    total_models: chain.totalModels,
  };
}

function createAnthropicModelsList(
  options: ResponsesRoutesOptions,
  status?: string,
): { object: "list"; data: AnthropicModelRecord[] } {
  const staticModels = options.config.models.map((model) => createAnthropicModelRecord(model));
  const chainModels = (options.config.modelChains ?? []).map((chain) => createAnthropicChainModelRecord(chain));
  const copilotModels = options.copilotProxyRegistry?.listModels().map((model) => createAnthropicCopilotModelRecord(model)) ?? [];

  return {
    object: "list",
    data: filterModelRecords([...staticModels, ...chainModels, ...copilotModels], status),
  };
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
      (isRecord(tc) && tc.type === "function" && typeof tc.name === "string")
    ) {
      normalized.tool_choice = tc as import("../contracts.js").ResponsesToolChoice;
    }
  }

  // Responses-only fields with no pivot equivalent (reasoning / include / store).
  // These are not Chat Completions fields — they reach buildChatCompletionRequest
  // so the translator can reject (400) or log+drop them per target surface, per
  // the translation-fidelity spec. They are intentionally NOT forwarded upstream.
  if (parsed.data.reasoning !== undefined) {
    const reasoning: ResponseRequest["reasoning"] = isRecord(parsed.data.reasoning)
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
  if (!isRecord(body)) {
    throw new RouteError(400, "Request body must be an object.");
  }

  const normalized: ParsedAnthropicMessagesRequest = {
    ...(body as Omit<AnthropicMessagesRequest, "model">),
  };

  if (body.model !== undefined && typeof body.model !== "string") {
    throw new RouteError(400, "Request body model must be a string.");
  }

  const model = normalizeOptionalString(
    typeof body.model === "string" ? body.model : undefined,
  );
  if (model) {
    normalized.model = model;
  }

  return normalized;
}

function parseChatCompletionsRequest(body: unknown): ParsedChatCompletionsRequest {
  if (!isRecord(body)) {
    throw new RouteError(400, "Request body must be an object.");
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new RouteError(400, "Request body messages must be a non-empty array.");
  }

  if (body.model !== undefined && typeof body.model !== "string") {
    throw new RouteError(400, "Request body model must be a string.");
  }

  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    throw new RouteError(400, "Request body stream must be a boolean.");
  }

  if (body.tools !== undefined && !Array.isArray(body.tools)) {
    throw new RouteError(400, "Request body tools must be an array when provided.");
  }

  const normalized: ParsedChatCompletionsRequest = {
    ...(body as Omit<ChatCompletionRequest, "model">),
    messages: body.messages as ChatCompletionRequest["messages"],
  };

  const model = normalizeOptionalString(
    typeof body.model === "string" ? body.model : undefined,
  );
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

/**
 * Wraps an `UpstreamTransport` so the resolved per-model/chain `settings`
 * (timeout, retries) reach the SDK call as per-call `PerRequestOptions`, without
 * folding them into the client cache key. A per-call options object already
 * supplied by the caller (e.g. a streaming handler's `{ signal, abortController }`
 * from Step 4) is merged with the settings' `timeoutMs`/`maxRetries` taking
 * precedence only when the caller did not already specify them — callers that
 * pass an explicit per-request override win over the chain-resolved default.
 *
 * Generic over the transport's native request/response types so it wraps any
 * `UpstreamTransport` (Chat-Completions, Responses, or Anthropic-Messages)
 * and preserves the input's concrete type.
 */
function withPerCallSettings<P_Req, P_Resp>(
  client: UpstreamTransport<P_Req, P_Resp>,
  settings: { timeoutMs?: number; maxRetries?: number },
): UpstreamTransport<P_Req, P_Resp> {
  // Build the merged per-call options, only assigning a field when a value is
  // actually present — required because `exactOptionalPropertyTypes` is on, so
  // assigning `undefined` to an optional property is a type error. A caller's
  // explicit per-request override wins over the chain-resolved default.
  const mergeOptions = (opts?: PerRequestOptions): PerRequestOptions => {
    const merged: PerRequestOptions = { ...opts };
    if (merged.timeoutMs === undefined && settings.timeoutMs !== undefined) {
      merged.timeoutMs = settings.timeoutMs;
    }
    if (merged.maxRetries === undefined && settings.maxRetries !== undefined) {
      merged.maxRetries = settings.maxRetries;
    }
    return merged;
  };
  return {
    createCompletion: (request, requestId, options) =>
      client.createCompletion(request, requestId, mergeOptions(options)),
    createCompletionStream: (request, requestId, options) =>
      client.createCompletionStream(request, requestId, mergeOptions(options)),
  };
}

export const responsesRoutes: FastifyPluginAsync<ResponsesRoutesOptions> = async (
  app,
  options,
) => {
  const log = app.log.child({ component: "responses-routes" });
  const clientCache = new Map<string, UpstreamTransport<unknown, unknown>>();
  const unknownFieldCounters = new Map<string, UnknownFieldCounters>();

  // Per-call timeout/retry settings threaded from the chain executor's
  // `resolveEffectiveSettings` (chain path) or `options.config.requestTimeoutMs`
  // (non-chain path). Applied at the per-call `PerRequestOptions` level — NOT
  // folded into the client cache key (which is
  // `${baseUrl}::${apiKey}::${upstreamSurface}`) so a cached client is never
  // pinned to a stale timeout and per-model overrides can differ between calls
  // to the same `baseUrl::apiKey` tuple. The surface segment in the cache key
  // means a provider exposing both Chat-Completions and Messages endpoints under
  // one `baseUrl::apiKey` yields two distinct cached transports (no collision).
  const getClient = (
    model: GatewayModelConfig,
    settings?: { timeoutMs?: number; maxRetries?: number },
  ): UpstreamTransport<unknown, unknown> => {
    ensureModelRuntimeReady(model);
    if (options.client) {
      return options.client;
    }

    const cacheKey = `${model.baseUrl}::${model.apiKey}::${model.upstreamSurface}`;
    const cached = clientCache.get(cacheKey);
    if (cached) {
      return settings ? withPerCallSettings(cached, settings) : cached;
    }

    const clientOptions: {
      baseUrl: string;
      apiKey: string;
      fetchFn?: typeof fetch;
      maxRetries: number;
      logger?: {
        debug(context: unknown, message?: string): void;
        info(context: unknown, message?: string): void;
        warn(context: unknown, message?: string): void;
        error(context: unknown, message?: string): void;
      };
    } = {
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
      maxRetries: options.config.maxRetries,
      logger: app.log.child({
        component: "upstream-client",
        upstreamBaseUrl: model.baseUrl,
      }),
    };
    if (options.fetchFn) {
      clientOptions.fetchFn = options.fetchFn;
    }

    // Select the native transport by the model's `upstreamSurface`. The
    // Copilot-proxy and chain branches call `getClient(model.modelConfig,
    // settings)` and still receive a Chat-Completions transport — those paths
    // always speak the pivot and the model's surface is `chat-completions`
    // (copilot path hardcodes it; chains' direct call uses the member's own
    // surface). Only the direct-model branch selects a non-CC native transport
    // through `selectedModel.upstreamSurface`; a `chat-completions` model is
    // unchanged in behavior.
    // Each native client implements `UpstreamTransport<SurfaceReq, SurfaceResp>`
    // for its own wire format. The cache is keyed by surface, so a given entry
    // only ever serves requests of its matching surface — the concrete request
    // type is paired correctly by the pipeline's `translatorsFor(upstreamSurface)`
    // seam. Widening to `UpstreamTransport<unknown, unknown>` at the cache
    // boundary lets one cache hold all three transports; the surface segment in
    // the cache key prevents a transport from serving the wrong surface.
    const client = (
      model.upstreamSurface === "responses"
        ? new ResponsesClient(clientOptions)
        : model.upstreamSurface === "anthropic-messages"
          ? new MessagesClient(clientOptions)
          : new ChatCompletionsClient(clientOptions)
    ) as UpstreamTransport<unknown, unknown>;
    clientCache.set(cacheKey, client);
    return settings ? withPerCallSettings(client, settings) : client;
  };

  const modelsListHandler = async (status?: string) => createModelsList(options, status);
  const anthropicModelsListHandler = async (status?: string) =>
    createAnthropicModelsList(options, status);
  const modelDetailHandler = async (
    request: FastifyRequest<{ Params: { model: string } }>,
    reply: FastifyReply,
  ) => {
    log.debug({ model: request.params.model }, "Serving model metadata detail.");
    const configured = getAllModelRecords(options).find(
      (model) => model.id === request.params.model,
    );

    if (!configured) {
      return reply.code(404).send({
        error: `Model \`${request.params.model}\` is not configured.`,
      });
    }

    if (hasAnthropicVersionHeader(request)) {
      return createAnthropicModelsList(options).data.find(
        (model) => model.id === request.params.model,
      );
    }

    return configured;
  };

  // --- Request pipeline ----------------------------------------------------
  // The shared copilot-proxy → chain → direct-model control flow lives in
  // `request-pipeline.ts` behind a `Surface` strategy. Each handler below is a
  // one-line delegation; the three surfaces supply the per-surface parsers and
  // translators. See `src/routes/request-pipeline.ts` for the rationale and
  // `CONTEXT.md` for the canonical-surface / pivot vocabulary.
  const pipeline = createRequestPipeline({
    config: options.config,
    log,
    ...(options.copilotProxyRegistry !== undefined
      ? { copilotProxyRegistry: options.copilotProxyRegistry }
      : {}),
    ...(options.allowedPrefixes !== undefined
      ? { allowedPrefixes: options.allowedPrefixes }
      : {}),
    getClient,
    unknownFieldCounters,
  });

  // Responses surface: `/v1/responses`. Translation matrix by upstreamSurface:
  //  - `chat-completions`: pivot translators (Responses → CC → Responses).
  //  - `responses`: identity (passthrough — swap model, forward, return as-is).
  //  - `anthropic-messages`: silent pivot fallback in v1 (CC pivot path).
  // Carries the Responses-only unknown-field policy and the per-surface copilot
  // stream / exit translators.
  const responsesSurface: Surface<ParsedResponseRequest> = {
    format: "gateway",
    parse: (body) => parseResponseRequest(body),
    translatorsFor: (upstreamSurface) => {
      // Diagonal: responses-native model from /v1/responses = passthrough. The
      // request side is parse → swap model → forward (the surface schema
      // `.passthrough()`es, so unknown fields survive); the response/stream
      // side is byte-for-byte (forward the upstream object/stream unchanged).
      if (upstreamSurface === "responses") {
        return {
          requestToCanonical: (parsed, upstreamModel) => ({ ...parsed, model: upstreamModel }),
          responseFromCanonical: (response) => response,
          streamFromCanonical: (upstream) => readableStreamToAsyncIterable(upstream),
        };
      }

      if (upstreamSurface === "chat-completions") {
        // Pivot path: Responses → Chat Completions (request) and CC → Responses
        // (response/stream). The native client is a ChatCompletionsClient, so
        // the upstream response IS a ChatCompletionResponse — narrow here.
        return {
          requestToCanonical: (parsed, upstreamModel) =>
            wrapFieldErrors(() =>
              buildChatCompletionRequest(
                { ...parsed, model: upstreamModel },
                { targetUpstreamSurface: upstreamSurface, log },
              ),
            ),
          responseFromCanonical: (response, opts) =>
            translateChatCompletionResponse(response as ChatCompletionResponse, opts),
          streamFromCanonical: (upstream, opts) =>
            translateStream(upstream, opts),
        };
      }

      // `anthropic-messages`: cross-family pair (Responses-client ↔
      // anthropic-messages-upstream) — silent pivot fallback in v1. Fall back
      // to the chat-completions pivot translators; the client is also CC-shaped
      // (see resolveClientSurface). No log/metric/header signals the fallback.
      return {
        requestToCanonical: (parsed, upstreamModel) =>
          wrapFieldErrors(() =>
            buildChatCompletionRequest(
              { ...parsed, model: upstreamModel },
              { targetUpstreamSurface: upstreamSurface, log },
            ),
          ),
        responseFromCanonical: (response, opts) =>
          translateChatCompletionResponse(response as ChatCompletionResponse, opts),
        streamFromCanonical: (upstream, opts) =>
          translateStream(upstream, opts),
      };
    },
    // The cross-family pair (responses-client ↔ anthropic-messages-upstream)
    // falls back to the chat-completions pivot: both translators AND client are
    // CC-shaped. The diagonal and chat-completions entries use the model's own
    // native surface.
    resolveClientSurface: (upstreamSurface) =>
      upstreamSurface === "anthropic-messages" ? "chat-completions" : upstreamSurface,
    buildTranslationOptions: (parsed, publicModel) => buildTranslationOptions(parsed, publicModel, log),
    copilotStreamTranslator: (handle, model, opts) =>
      translateCopilotResponseStream(handle, model, opts ?? { model }),
    handleUnknownFields: handleResponsesUnknownFields,
  };

  // Anthropic surface: `/v1/messages`. Translation matrix by upstreamSurface:
  //  - `anthropic-messages`: identity (passthrough — swap model, forward, return as-is).
  //  - `chat-completions`: pivot translators (Anthropic → CC → Anthropic).
  //  - `responses`: silent pivot fallback in v1 (CC pivot path).
  // Carries the Anthropic-only 406 streaming fallback.
  const anthropicSurface: Surface<ParsedAnthropicMessagesRequest> = {
    format: "anthropic",
    parse: (body) => parseAnthropicMessagesRequest(body),
    translatorsFor: (upstreamSurface) => {
      // Diagonal: anthropic-messages-native model from /v1/messages = passthrough.
      // Request side is parse → swap model → forward; response/stream side is
      // byte-for-byte (forward the upstream object/stream unchanged).
      if (upstreamSurface === "anthropic-messages") {
        return {
          requestToCanonical: (parsed, upstreamModel) => ({ ...parsed, model: upstreamModel }),
          responseFromCanonical: (response) => response,
          streamFromCanonical: (upstream) => readableStreamToAsyncIterable(upstream),
        };
      }

      // `chat-completions`: pivot path. The native client is a
      // ChatCompletionsClient, so the upstream response IS a
      // ChatCompletionResponse — narrow here.
      if (upstreamSurface === "chat-completions") {
        return {
          requestToCanonical: (parsed, upstreamModel) => {
            try {
              return buildChatCompletionRequestFromAnthropic({ ...parsed, model: upstreamModel });
            } catch (error) {
              throw new RouteError(400, error instanceof Error ? error.message : String(error));
            }
          },
          responseFromCanonical: (response, ctx) =>
            translateChatCompletionResponseToAnthropic(response as ChatCompletionResponse, ctx),
          streamFromCanonical: (upstream, ctx) =>
            translateAnthropicStream(upstream, ctx),
        };
      }

      // `responses`: cross-family pair (anthropic-messages-client ↔
      // responses-upstream) — silent pivot fallback in v1. Fall back to the
      // chat-completions pivot translators; the client is also CC-shaped (see
      // resolveClientSurface). No log/metric/header signals the fallback.
      return {
        requestToCanonical: (parsed, upstreamModel) => {
          try {
            return buildChatCompletionRequestFromAnthropic({ ...parsed, model: upstreamModel });
          } catch (error) {
            throw new RouteError(400, error instanceof Error ? error.message : String(error));
          }
        },
        responseFromCanonical: (response, ctx) =>
          translateChatCompletionResponseToAnthropic(response as ChatCompletionResponse, ctx),
        streamFromCanonical: (upstream, ctx) =>
          translateAnthropicStream(upstream, ctx),
      };
    },
    // The cross-family pair (anthropic-messages-client ↔ responses-upstream)
    // falls back to the chat-completions pivot: both translators AND client are
    // CC-shaped. The diagonal and chat-completions entries use the model's own
    // native surface.
    resolveClientSurface: (upstreamSurface) =>
      upstreamSurface === "responses" ? "chat-completions" : upstreamSurface,
    copilotStreamTranslator: (handle, model) =>
      translateCopilotAnthropicStream(handle, model),
    onStream406: async ({ client, upstreamRequest, requestId, model, timeoutMs, reply }) => {
      const { stream: _stream, ...nonStreamingUpstreamRequest } = upstreamRequest;
      const upstreamResponse = await client.createCompletion(nonStreamingUpstreamRequest, requestId, {
        timeoutMs,
      });
      const anthropicResponse = translateChatCompletionResponseToAnthropic(upstreamResponse, {
        model,
      });

      setSseHeaders(reply.code(200))
        .header("cache-control", "no-cache, no-transform")
        .header("connection", "keep-alive")
        .header("x-accel-buffering", "no");

      return reply.send(Readable.from(createAnthropicMessageResponseStream(anthropicResponse)));
    },
  };

  // Chat Completions surface: `/v1/chat/completions`. Speaks the canonical
  // pivot natively on the diagonal. Translation matrix by upstreamSurface:
  //  - `chat-completions`: identity (passthrough — swap model, forward, return as-is).
  //  - `responses`: v1 MUST native reverse translators (CC → Responses request,
  //    Responses → CC response/stream) feeding a ResponsesClient.
  //  - `anthropic-messages`: v1 MUST native reverse translators (CC → Anthropic
  //    request, Anthropic → CC response/stream) feeding a MessagesClient.
  const chatCompletionsSurface: Surface<ParsedChatCompletionsRequest> = {
    format: "openai",
    parse: (body) => parseChatCompletionsRequest(body),
    translatorsFor: (upstreamSurface) => {
      // `responses`: v1 MUST native pair. CC request → Responses request; the
      // upstream Responses response/stream → CC. The native client is a
      // ResponsesClient (no pivot hop).
      if (upstreamSurface === "responses") {
        return {
          requestToCanonical: (parsed, upstreamModel) =>
            buildResponsesRequestFromChatCompletion({ ...parsed, model: upstreamModel }),
          responseFromCanonical: (response, opts) =>
            translateResponsesResponseToChatCompletion(
              response as ResponsesStyleResponse,
              opts,
            ),
          streamFromCanonical: (upstream, opts) => {
            const translator = createChatCompletionFromResponsesStreamTranslator(opts);
            return translateWithStreamTranslator(upstream, translator);
          },
        };
      }

      // `anthropic-messages`: v1 MUST native pair. CC request → Anthropic
      // request; the upstream Anthropic response/stream → CC. The native client
      // is a MessagesClient (no pivot hop).
      if (upstreamSurface === "anthropic-messages") {
        return {
          requestToCanonical: (parsed, upstreamModel) => {
            try {
              return buildAnthropicRequestFromChatCompletion({ ...parsed, model: upstreamModel });
            } catch (error) {
              if (error instanceof TranslatorFieldError) {
                throw new RouteError(400, error.message, { field: error.field });
              }
              throw new RouteError(400, error instanceof Error ? error.message : String(error));
            }
          },
          responseFromCanonical: (response, opts) =>
            translateAnthropicResponseToChatCompletion(
              response as AnthropicMessageResponse,
              opts,
            ),
          streamFromCanonical: (upstream, opts) => {
            const translator = createChatCompletionFromAnthropicStreamTranslator(opts);
            return translateWithStreamTranslator(upstream, translator);
          },
        };
      }

      // Diagonal / default: `chat-completions` (or any unrecognized value,
      // treated as the chat-completions default per `parseUpstreamSurface`) =
      // identity (passthrough — swap model, forward, return as-is).
      return {
        requestToCanonical: (parsed, upstreamModel) => ({ ...parsed, model: upstreamModel }),
        responseFromCanonical: (response) => response,
        streamFromCanonical: (upstream) => readableStreamToAsyncIterable(upstream),
      };
    },
  };

  const responsesHandler = (
    request: FastifyRequest<{ Body: unknown }>,
    reply: FastifyReply,
  ) => pipeline.handle(responsesSurface, request, reply);

  const anthropicMessagesHandler = (
    request: FastifyRequest<{ Body: unknown }>,
    reply: FastifyReply,
  ) => pipeline.handle(anthropicSurface, request, reply);

  const chatCompletionsHandler = (
    request: FastifyRequest<{ Body: unknown }>,
    reply: FastifyReply,
  ) => pipeline.handle(chatCompletionsSurface, request, reply);

  const anthropicCountTokensHandler = async (
    request: FastifyRequest<{ Body: unknown }>,
    reply: FastifyReply,
  ) => {
    try {
      const parsedRequest = parseAnthropicMessagesRequest(request.body);
      const selectedTarget = resolveModel(options.config, parsedRequest.model);
      const modelName = isChainDescriptor(selectedTarget)
        ? `chain-${selectedTarget.chain.name}`
        : selectedTarget.name;
      const normalizedRequest: AnthropicMessagesRequest = {
        ...parsedRequest,
        model: modelName,
      };

      return reply.code(200).send({
        input_tokens: estimateAnthropicInputTokens(normalizedRequest),
      });
    } catch (error) {
      return sendRouteError(reply, error, log, "anthropic", request.id);
    }
  };

  app.get("/models", async (request) => {
    const status = getStatusFilter(request);
    log.debug(
      { configuredModels: options.config.models.map((model) => model.name) },
      "Serving models list.",
    );
    return modelsListHandler(status);
  });
  app.get("/v1/models", async (request) => {
    const status = getStatusFilter(request);
    log.debug(
      {
        configuredModels: options.config.models.map((model) => model.name),
        anthropic: hasAnthropicVersionHeader(request),
      },
      "Serving models list.",
    );
    return hasAnthropicVersionHeader(request)
      ? anthropicModelsListHandler(status)
      : modelsListHandler(status);
  });
  app.get("/models/:model", modelDetailHandler);
  app.get("/v1/models/:model", modelDetailHandler);
  app.post("/responses", responsesHandler);
  app.post("/v1/responses", responsesHandler);
  app.post("/v1/chat/completions", chatCompletionsHandler);
  app.post("/v1/messages", anthropicMessagesHandler);
  app.post("/v1/messages/count_tokens", anthropicCountTokensHandler);
};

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
  if (!isRecord(query) || typeof query.status !== "string") {
    return undefined;
  }

  return normalizeOptionalString(query.status);
}

function formatZodError(error: z.ZodError): string {
  const issues = error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "body";
    return `${path}: ${issue.message}`;
  });

  return `Invalid /responses request body: ${issues.join("; ")}`;
}

function isResponseInput(value: unknown): value is ResponseInput {
  return (
    typeof value === "string" ||
    isResponseInputItem(value) ||
    (Array.isArray(value) && value.every(isResponseInputItem))
  );
}

function isResponseInputItem(value: unknown): value is ResponseInputItem {
  if (!isRecord(value)) {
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
  if (!isRecord(value)) {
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
    isRecord(value) &&
    value.type === "function" &&
    typeof value.name === "string" &&
    (value.description === undefined || typeof value.description === "string") &&
    (value.parameters === undefined || isRecord(value.parameters))
  );
}

function isResponseContentPart(
  value: unknown,
): value is ResponseMessageItem["content"] extends infer Content
  ? Content extends Array<infer Item>
    ? Item
    : never
  : never {
  if (!isRecord(value) || typeof value.type !== "string") {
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
    if (isRecord(value.image_url)) {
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
