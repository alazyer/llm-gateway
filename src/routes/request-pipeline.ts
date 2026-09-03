/**
 * Request pipeline — the deep module behind the three inference surfaces.
 *
 * `responsesHandler`, `anthropicMessagesHandler`, and `chatCompletionsHandler`
 * previously each inlined the same control-flow skeleton (~700 lines combined):
 * parse → resolve target (copilot-proxy / chain / direct-model) → capability
 * gating → translate-to-canonical / pass-through → invoke backend transport →
 * translate-from-canonical / pass-through → stream/non-stream mode (SSE framing
 * + disconnect wiring) → `sendRouteError(format)` catch.
 *
 * That skeleton lives once here, behind a small {@link Surface} strategy
 * interface. Each route handler collapses to a single `pipeline.handle(...)`
 * call. The surface supplies its parser, its translators (keyed by the model's
 * `upstreamSurface`), its error format, and — only where genuinely
 * surface-specific — an optional hook for the Responses unknown-field policy or
 * the Anthropic 406 streaming fallback.
 *
 * **Canonical surface (the pivot).** Chat Completions is the gateway's internal
 * hub: the copilot-proxy branch and the chain branch both take a
 * `ChatCompletionRequest` as input (they speak pivot on the way in), and all
 * Responses / Anthropic exit translation translates *from* Chat Completions
 * *to* the requesting surface. The direct-model branch may bypass the pivot
 * when the gateway surface equals the model's upstream surface (no translation
 * needed) — today no model does this (every `upstreamSurface` is
 * `"chat-completions"`), but the seam is real and wired so a future
 * Responses-native or Anthropic-native upstream flows through unchanged.
 *
 * **Behavior-preserving.** This extraction reproduces the three handlers'
 * observable behavior byte-for-byte; the existing route/translation/resilience
 * tests are the acceptance gate. The disconnect-wiring difference between the
 * chain path (bare `AbortController` + immediate `once("close")`, because
 * `executeChainStream` yields an already-established stream) and the
 * direct-model path (deferred `createUpstreamDisconnectController().arm()`,
 * because `await client.createCompletionStream` has not resolved when Fastify's
 * early `request.raw` 'close' fires) is load-bearing (COM-434) and is
 * preserved as-is, not consolidated.
 */

import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionUsage,
  ChatToolCallDelta,
  ModelChainConfig,
  ResponsesToolChoice,
} from "../contracts.js";
import type { AppConfig, GatewayModelConfig, UpstreamSurface } from "../config.js";
import { parseUpstreamSurface } from "../config.js";
import {
  executeChain,
  executeChainStream,
  type ChainDescriptor,
} from "../chain-executor.js";
import type {
  CopilotProxyConnectionRegistry,
  CopilotProxyRequestHandle,
  CopilotProxyStreamMessage,
  RegisteredCopilotProxyModel,
} from "../copilot-proxy/registry.js";
import {
  type ChatCompletionsTransport,
  UpstreamHttpError,
} from "../upstream/chat-completions-client.js";
import type { UpstreamTransport } from "../upstream/transport.js";
import { flattenChatMessageContentToText, requestUsesTools, setSseHeaders } from "../shared.js";
import {
  findChain,
  findConfiguredModel,
  ensureModelRuntimeReady as ensureModelRuntimeReadyShared,
} from "./model-resolution.js";
import { sendRouteError, type ErrorFormat } from "./error-senders.js";
import { RouteError } from "../errors.js";

// Re-export so callers (responses.ts) that previously imported these from the
// route module can still reach them without a second import site.
export { type ErrorFormat } from "./error-senders.js";
export type { UpstreamSurface } from "../config.js";

/**
 * Options carried through a Responses-surface translation: the public model name
 * to stamp on output, plus the sampling parameters the Responses API surfaces
 * separately from the chat-completions request body.
 */
export interface TranslationOptions {
  temperature?: number;
  top_p?: number;
  model?: string;
  /** The client's requested `tool_choice`, threaded through for response fidelity. */
  tool_choice?: ResponsesToolChoice;
  /** Logger threaded to translators for log+drop observability paths; absent → silent. */
  log?: { warn(context: unknown, message?: string): void };
}

/** Per-model rolling counters for the Responses unknown-field warning/enforce policy. */
export interface UnknownFieldCounters {
  warn: number;
  enforce: number;
}

/**
 * The minimal shape a surface's parsed request must expose to the pipeline
 * core: an optional model name and an optional stream flag. Each surface's
 * parser returns its own richer type; this is the structural floor the pipeline
 * reads. `tools`/`tool_choice` are read via {@link requestUsesTools}.
 */
export interface ParsedRequest {
  model?: string;
  stream?: boolean;
  tools?: unknown[];
  tool_choice?: unknown;
}

/**
 * The translators a surface uses to cross the seam between its wire shape and
 * the canonical pivot (Chat Completions). For the Chat Completions gateway
 * surface every entry is an identity translator (it speaks pivot natively); for
 * the Responses and Anthropic surfaces, the `"chat-completions"` entry is the
 * real translator and a future `"responses"`/`"anthropic-messages"` entry
 * would be identity.
 */
export interface CanonicalTranslators<
  P extends ParsedRequest = ParsedRequest,
  N_Req = unknown,
  N_Resp = unknown,
> {
  /** Parsed surface request → native upstream request for this pair. */
  requestToCanonical: (parsed: P, upstreamModel: string) => N_Req;
  /** Native upstream response → surface response shape. */
  responseFromCanonical: (
    response: N_Resp,
    opts: TranslationOptions,
  ) => unknown;
  /** Native upstream stream → surface SSE frames. */
  streamFromCanonical: (
    upstream: ReadableStream<Uint8Array>,
    opts: TranslationOptions,
  ) => AsyncIterable<string | Uint8Array>;
}

/**
 * Per-surface strategy. The pipeline core knows only "copilot-proxy → chain →
 * direct-model, stream/non-stream"; everything that genuinely varies by
 * surface lives here. Generic in `P` (the surface's parsed-request type) so the
 * pipeline reads typed fields rather than `unknown`.
 */
export interface Surface<P extends ParsedRequest = ParsedRequest> {
  /** Error response format for this surface. */
  format: ErrorFormat;
  /** Parse the raw request body into the surface's parsed-request shape. */
  parse: (body: unknown) => P;
  /** Translators keyed by the model's `upstreamSurface`. */
  translatorsFor: (upstreamSurface: UpstreamSurface) => CanonicalTranslators<P, unknown, unknown>;
  /**
   * Resolve which client surface `getClient` should select for a given
   * `upstreamSurface`. Defaults to `upstreamSurface` itself (the native client).
   * The four cross-family pairs (Responses-client↔anthropic-messages-upstream,
   * anthropic-messages-client↔responses-upstream) fall back to the
   * Chat-Completions pivot path in v1 — both the translators AND the client are
   * CC-shaped there, so this returns `"chat-completions"` for those pairs. The
   * fallback is SILENT in v1 (no log/metric/header).
   */
  resolveClientSurface?: (upstreamSurface: UpstreamSurface) => UpstreamSurface;
  /** Build the per-surface {@link TranslationOptions} for the Responses path. */
  buildTranslationOptions?: (parsed: P, publicModel: string) => TranslationOptions;
  /**
   * Copilot-proxy branch: the per-surface stream translator over the
   * synthesized `chat.completion.chunk` pivot frames. Omitted when the surface
   * forwards those frames raw (Chat Completions).
   */
  copilotStreamTranslator?: (
    handle: CopilotProxyRequestHandle,
    model: string,
    opts?: TranslationOptions,
  ) => AsyncIterable<string>;
  /** Responses-only: unknown top-level field warning/enforce. */
  handleUnknownFields?: (
    model: GatewayModelConfig,
    body: unknown,
    counters: Map<string, UnknownFieldCounters>,
    log: FastifyInstance["log"],
    requestId: string,
  ) => void;
  /**
   * Anthropic-only: 406 streaming fallback. When the upstream rejects a
   * streaming `Accept` header with HTTP 406, retry non-stream and synthesize a
   * full Anthropic SSE stream from the response.
   */
  onStream406?: (ctx: {
    client: ChatCompletionsTransport;
    upstreamRequest: ChatCompletionRequest;
    requestId: string;
    model: string;
    timeoutMs: number;
    reply: FastifyReply;
  }) => Promise<FastifyReply>;
}

/** Explicit plugin state the pipeline closes over (Q2=b: accept deps, don't create them). */
export interface PipelineContext {
  config: AppConfig;
  log: FastifyInstance["log"];
  copilotProxyRegistry?: CopilotProxyConnectionRegistry;
  allowedPrefixes?: readonly string[];
  /**
   * Resolves an `UpstreamTransport` for a model, with optional per-call
   * settings. The transport is selected by the model's `upstreamSurface`:
   * `chat-completions` → `ChatCompletionsClient`, `responses` →
   * `ResponsesClient`, `anthropic-messages` → `MessagesClient`. The Copilot-proxy
   * and chain branches still receive a Chat-Completions transport (those paths
   * always speak the pivot); only the direct-model branch selects a non-CC
   * native transport.
   */
  getClient: (
    model: GatewayModelConfig,
    settings?: { timeoutMs?: number; maxRetries?: number },
  ) => UpstreamTransport<unknown, unknown>;
  unknownFieldCounters: Map<string, UnknownFieldCounters>;
}

/**
 * Create a disconnect `AbortController` for a streaming upstream call, and
 * return an `arm()` function that wires it to the client-disconnect signal.
 *
 * `arm()` MUST be called only after the upstream stream is established (i.e.
 * after `await client.createCompletionStream(...)` resolves). In Fastify,
 * `request.raw`'s `'close'` event can fire early — once the request body is
 * consumed, before the upstream stream is set up. Registering the listener
 * before the `await` would forward that spurious early `'close'` and abort the
 * controller before the OpenAI SDK even makes the upstream call; the SDK sees
 * `signal.aborted === true` at call time and throws `APIUserAbortError`
 * (mapped to a 502). By deferring `arm()` until the stream exists, only a
 * genuine mid-stream client disconnect aborts the upstream fetch, and the
 * in-stream watchdog/consumer in `createSseReadableStream` still observes the
 * abort via the same controller. This mirrors the per-attempt controller
 * pattern already used by `executeChainStream`.
 */
function createUpstreamDisconnectController(request: FastifyRequest): {
  controller: AbortController;
  arm: () => void;
} {
  const controller = new AbortController();
  let armed = false;
  return {
    controller,
    arm: () => {
      if (armed) {
        return;
      }
      armed = true;
      // Idempotent: `once` fires at most once, and `abort()` is a no-op after
      // the first call. On normal stream completion the controller is untouched
      // (close fires after the stream is already drained).
      request.raw.once("close", () => controller.abort());
    },
  };
}

function getAllowedCopilotPrefixes(ctx: PipelineContext): readonly string[] {
  return ctx.allowedPrefixes ?? ctx.config.copilotProxy?.allowedPrefixes ?? ["copilot-"];
}

function isAllowedCopilotProxyModel(modelName: string, ctx: PipelineContext): boolean {
  return getAllowedCopilotPrefixes(ctx).some((prefix) => modelName.startsWith(prefix));
}

export function normalizeOptionalString(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function getEffectiveRequestedModel(
  config: AppConfig,
  requestedModel?: string,
): string | undefined {
  const normalizedModel = normalizeOptionalString(requestedModel);
  if (normalizedModel) {
    return normalizedModel;
  }

  if (config.defaultModel) {
    return config.defaultModel;
  }

  if (config.models.length === 1) {
    return config.models[0]!.name;
  }

  return undefined;
}

function getCopilotProxyModelOrThrow(
  ctx: PipelineContext,
  requestedModel?: string,
): RegisteredCopilotProxyModel | undefined {
  const effectiveModel = getEffectiveRequestedModel(ctx.config, requestedModel);
  if (!effectiveModel || !isAllowedCopilotProxyModel(effectiveModel, ctx)) {
    return undefined;
  }

  const model = ctx.copilotProxyRegistry?.findModel(effectiveModel);
  if (!model) {
    throw new RouteError(
      503,
      "Copilot models unavailable — VS Code extension not connected.",
    );
  }

  return model;
}

function buildCopilotProxyRequest(
  model: RegisteredCopilotProxyModel,
  request: ChatCompletionRequest,
): import("@llm-gateway/shared").CopilotProxyRequestMessage {
  const proxyRequest: import("@llm-gateway/shared").CopilotProxyRequestMessage = {
    type: "request",
    id: randomUUID(),
    model: model.id,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: flattenChatMessageContentToText(message.content),
      ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
      ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
    })),
  };

  const params: import("@llm-gateway/shared").CopilotProxyRequestParams = {};
  if (request.stream !== undefined) {
    params.stream = request.stream;
  }
  if (request.temperature !== undefined) {
    params.temperature = request.temperature;
  }
  if (request.top_p !== undefined) {
    params.top_p = request.top_p;
  }
  const maxTokens = normalizeCopilotMaxTokens(request.max_completion_tokens);
  if (maxTokens !== undefined) {
    params.max_tokens = maxTokens;
  }
  if (request.stop !== undefined) {
    params.stop = request.stop;
  }
  if (request.user !== undefined) {
    params.user = request.user;
  }
  if (request.metadata !== undefined) {
    params.metadata = request.metadata;
  }
  if (request.tool_choice !== undefined) {
    params.tool_choice = request.tool_choice;
  }

  if (Object.keys(params).length > 0) {
    proxyRequest.params = params;
  }

  if (request.tools !== undefined && request.tools.length > 0) {
    proxyRequest.tools = request.tools;
  }

  return proxyRequest;
}

function dispatchCopilotProxyRequest(
  ctx: PipelineContext,
  model: RegisteredCopilotProxyModel,
  request: ChatCompletionRequest,
): CopilotProxyRequestHandle {
  const handle = ctx.copilotProxyRegistry?.dispatchRequest(
    buildCopilotProxyRequest(model, request),
  );

  if (!handle) {
    throw new RouteError(
      503,
      "Copilot models unavailable — VS Code extension not connected.",
    );
  }

  return handle;
}

export function translateCopilotUsage(
  usage: import("@llm-gateway/shared").CopilotProxyUsage | undefined,
): ChatCompletionUsage | undefined {
  if (!usage) {
    return undefined;
  }

  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens ?? usage.input_tokens + usage.output_tokens,
  };
}

export function getCopilotErrorStatus(message: CopilotProxyStreamMessage): number {
  return message.type === "stream_error" && message.error.status
    ? message.error.status
    : 502;
}

async function collectCopilotCompletion(
  handle: CopilotProxyRequestHandle,
  modelId: string,
): Promise<ChatCompletionResponse> {
  let content = "";
  let usage: ChatCompletionUsage | undefined;
  const toolCallStates = new Map<number, ChatToolCallDelta>();

  for await (const message of handle.events) {
    if (message.type === "stream_delta") {
      if (message.content_type === "text") {
        content += message.content;
      } else if (message.content_type === "tool_call") {
        const existing = toolCallStates.get(message.content.index) ?? {
          index: message.content.index,
        };
        if (message.content.id !== undefined) {
          existing.id = message.content.id;
        }
        if (message.content.type !== undefined) {
          existing.type = message.content.type;
        }
        if (message.content.function !== undefined) {
          existing.function = {
            name: `${existing.function?.name ?? ""}${message.content.function.name ?? ""}`,
            arguments: `${existing.function?.arguments ?? ""}${message.content.function.arguments ?? ""}`,
          };
        }
        toolCallStates.set(message.content.index, existing);
      } else if (message.content_type === "usage") {
        usage = translateCopilotUsage(message.content);
      }
      continue;
    }

    if (message.type === "stream_done") {
      usage = translateCopilotUsage(message.usage) ?? usage;
      const toolCalls = [...toolCallStates.values()]
        .sort((left, right) => left.index - right.index)
        .map((toolCall, index) => ({
          id: toolCall.id ?? `call_${index}`,
          type: "function" as const,
          function: {
            name: toolCall.function?.name ?? "tool",
            arguments: toolCall.function?.arguments ?? "{}",
          },
        }));

      return {
        id: `chatcmpl_${randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: modelId,
        choices: [
          {
            index: 0,
            finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
            message: {
              role: "assistant",
              content: content.length > 0 ? content : null,
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
            },
          },
        ],
        ...(usage ? { usage } : {}),
      };
    }

    throw new RouteError(getCopilotErrorStatus(message), message.error.message);
  }

  throw new RouteError(502, "Copilot proxy extension closed the request without a response.");
}

export function createCopilotChatCompletionChunk(
  modelId: string,
  message: CopilotProxyStreamMessage,
  streamId: string,
  created: number,
): ChatCompletionResponse {
  const base = {
    id: streamId,
    object: "chat.completion.chunk",
    created,
    model: modelId,
  };

  if (message.type === "stream_done") {
    const usage = translateCopilotUsage(message.usage);
    return {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(usage ? { usage } : {}),
    };
  }

  if (message.type === "stream_error") {
    throw new RouteError(getCopilotErrorStatus(message), message.error.message);
  }

  if (message.content_type === "text") {
    return {
      ...base,
      choices: [
        {
          index: 0,
          delta: { content: message.content },
          finish_reason: null,
        },
      ],
    };
  }

  if (message.content_type === "tool_call") {
    return {
      ...base,
      choices: [
        {
          index: 0,
          delta: { tool_calls: [message.content] },
          finish_reason: null,
        },
      ],
    };
  }

  return {
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: null }],
  };
}

export async function* createCopilotChatCompletionStream(
  handle: CopilotProxyRequestHandle,
  modelId: string,
): AsyncGenerator<string> {
  const streamId = `chatcmpl_${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);

  for await (const message of handle.events) {
    if (message.type === "stream_delta" && (message.content_type === "usage" || message.content_type === "progress")) {
      continue;
    }

    const chunk = createCopilotChatCompletionChunk(modelId, message, streamId, created);
    yield `data: ${JSON.stringify(chunk)}\n\n`;

    if (message.type === "stream_done") {
      yield "data: [DONE]\n\n";
      return;
    }
  }

  throw new RouteError(502, "Copilot proxy extension closed the request without a response.");
}

// ---------------------------------------------------------------------------
// Stream / iterable adapters
// ---------------------------------------------------------------------------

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

function setChainResponseHeaders(reply: FastifyReply, chain: ModelChainConfig): void {
  reply.header("x-chain-model", `chain-${chain.name}`);
  if (chain.status !== "active") {
    reply.header("x-chain-status", chain.status);
  }
}

export function isChainDescriptor(result: GatewayModelConfig | ChainDescriptor): result is ChainDescriptor {
  return typeof result === "object" && result !== null && (result as { type?: unknown }).type === "chain";
}

export function resolveModel(
  config: AppConfig,
  requestedModel?: string,
): GatewayModelConfig | ChainDescriptor {
  const normalizedModel = normalizeOptionalString(requestedModel);

  if (normalizedModel) {
    if (normalizedModel.startsWith("chain-")) {
      const chainName = normalizedModel.slice("chain-".length);
      const chain = findChain(config, chainName);
      if (!chain) {
        throw new RouteError(404, `Chain \`${chainName}\` is not configured.`);
      }

      return { type: "chain", chain };
    }

    const configured = findConfiguredModel(config, normalizedModel);
    if (configured) {
      return configured;
    }

    throw new RouteError(404, `Model \`${normalizedModel}\` is not configured.`);
  }

  if (config.defaultModel) {
    if (config.defaultModel.startsWith("chain-")) {
      const chainName = config.defaultModel.slice("chain-".length);
      const chain = findChain(config, chainName);
      if (!chain) {
        throw new RouteError(404, `Chain \`${chainName}\` is not configured.`);
      }

      return { type: "chain", chain };
    }

    const configuredDefault = findConfiguredModel(config, config.defaultModel);
    if (configuredDefault) {
      return configuredDefault;
    }

    throw new RouteError(404, `Model \`${config.defaultModel}\` is not configured.`);
  }

  if (config.models.length === 1) {
    return config.models[0]!;
  }

  throw new RouteError(404, "No model is configured for this request.");
}

export function ensureModelRuntimeReady(
  model: GatewayModelConfig,
): asserts model is GatewayModelConfig & { apiKey: string } {
  ensureModelRuntimeReadyShared(model, (message) => new RouteError(500, message));
}

function ensureModelActive(model: GatewayModelConfig): void {
  if (model.status === "inactive") {
    const reason = model.statusReason ?? `Model \`${model.name}\` is inactive.`;
    throw new RouteError(503, reason);
  }
}

function ensureChainRuntimeReady(chain: ModelChainConfig): void {
  for (const entry of chain.models) {
    if (!entry.modelConfig.baseUrl || !entry.modelConfig.apiKey) {
      throw new RouteError(
        500,
        `Chain \`${chain.name}\` references model \`${entry.name}\` that is missing runtime configuration.`,
      );
    }
  }
}

function ensureChainRequestCompatibility(
  chain: ModelChainConfig,
  stream: boolean,
  usesTools: boolean,
): void {
  const activeModels = chain.models.filter((entry) => entry.modelConfig.status === "active");

  if (stream) {
    const unsupported = activeModels.find((entry) => !entry.modelConfig.supportsStreaming);
    if (unsupported) {
      throw new RouteError(400, `Model \`${unsupported.name}\` does not support streaming.`);
    }
  }

  if (usesTools) {
    const unsupported = activeModels.find((entry) => !entry.modelConfig.supportsTools);
    if (unsupported) {
      throw new RouteError(400, `Model \`${unsupported.name}\` does not support tools.`);
    }
  }
}

function normalizeCopilotMaxTokens(value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  return Math.max(16, value);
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

// ---------------------------------------------------------------------------
// Responses-only: unknown top-level field policy
// ---------------------------------------------------------------------------

const RESPONSES_ALLOWED_TOP_LEVEL_FIELDS = new Set([
  "model",
  "input",
  "instructions",
  "stream",
  "temperature",
  "top_p",
  "max_output_tokens",
  "metadata",
  "user",
  "tools",
  "tool_choice",
]);

/**
 * Local `isRecord` variant for the Responses unknown-field scan. NOTE: this
 * ACCEPTS arrays (unlike the `shared.ts` `isRecord`, which rejects them) —
 * preserved verbatim from the original `responses.ts` to avoid a behavior
 * change. See architecture review Candidate 8 for the divergence (a follow-up).
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function listUnknownResponsesTopLevelFields(body: unknown): string[] {
  if (!isRecord(body)) {
    return [];
  }

  return Object.keys(body)
    .filter((field) => !RESPONSES_ALLOWED_TOP_LEVEL_FIELDS.has(field))
    .sort();
}

/**
 * Increment the rolling per-model counter for a given unknown-field mode and
 * return the new count. Matches the original inline `incrementUnknownFieldCounter`.
 */
function incrementUnknownFieldCounter(
  counters: Map<string, UnknownFieldCounters>,
  publicModel: string,
  mode: "warn" | "enforce",
): number {
  const existing = counters.get(publicModel) ?? { warn: 0, enforce: 0 };
  existing[mode] += 1;
  counters.set(publicModel, existing);
  return existing[mode];
}

/**
 * Responses-only unknown-field policy: warn (and count) or enforce (400),
 * per the selected model's `unknownFieldMode`. Surfaced as the
 * `Surface.handleUnknownFields` hook for the Responses surface.
 */
export function handleResponsesUnknownFields(
  model: GatewayModelConfig,
  body: unknown,
  counters: Map<string, UnknownFieldCounters>,
  log: FastifyInstance["log"],
  requestId: string,
): void {
  const unknownFieldMode = model.unknownFieldMode;
  const unknownTopLevelFields = listUnknownResponsesTopLevelFields(body);

  if (unknownTopLevelFields.length > 0) {
    const unknownFieldModeCount = incrementUnknownFieldCounter(
      counters,
      model.name,
      unknownFieldMode,
    );

    log.warn(
      {
        requestId,
        publicModel: model.name,
        unknownFieldMode,
        unknownFields: unknownTopLevelFields,
        unknownFieldCount: unknownTopLevelFields.length,
        unknownFieldModeCount,
      },
      "Detected unknown top-level /responses request fields.",
    );

    if (unknownFieldMode === "enforce") {
      throw new RouteError(400, "Unknown /responses fields.", {
        unknown_fields: unknownTopLevelFields,
      });
    }
  }
}

/**
 * Construct the request pipeline. The returned `handle(surface, request,
 * reply)` runs the shared copilot-proxy → chain → direct-model control flow,
 * delegating surface-specific parsing/translation/formatting to `surface`.
 */
export function createRequestPipeline(ctx: PipelineContext): {
  handle: <P extends ParsedRequest>(surface: Surface<P>, request: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => Promise<FastifyReply>;
} {
  const log = ctx.log;

  async function handle<P extends ParsedRequest>(
    surface: Surface<P>,
    request: FastifyRequest<{ Body: unknown }>,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    try {
      const parsedRequest = surface.parse(request.body);
      const stream = parsedRequest.stream ?? false;
      const requestedModel = parsedRequest.model;
      log.info(
        {
          requestId: request.id,
          path: request.url,
          stream,
          requestedModel: requestedModel ?? null,
        },
        `Handling ${surface.format} request.`,
      );

      // --- Copilot-proxy branch -------------------------------------------
      const copilotModel = getCopilotProxyModelOrThrow(ctx, requestedModel);
      if (copilotModel) {
        if (stream && !copilotModel.capabilities.supports_streaming) {
          throw new RouteError(
            400,
            `Model \`${copilotModel.id}\` does not support streaming.`,
          );
        }

        if (requestUsesTools(parsedRequest) && !copilotModel.capabilities.supports_tools) {
          throw new RouteError(
            400,
            `Model \`${copilotModel.id}\` does not support tools.`,
          );
        }

        const translators = surface.translatorsFor("chat-completions");
        // The copilot-proxy branch always speaks the Chat-Completions pivot, so
        // the `"chat-completions"` translator entry produces a
        // `ChatCompletionRequest`; narrow from the widened `unknown` here.
        const upstreamRequest = translators.requestToCanonical(
          { ...parsedRequest, model: copilotModel.native_id },
          copilotModel.native_id,
        ) as ChatCompletionRequest;
        const handle = dispatchCopilotProxyRequest(ctx, copilotModel, upstreamRequest);
        const copilotOpts = surface.buildTranslationOptions?.(parsedRequest, copilotModel.id) ?? { model: copilotModel.id };

        if (stream) {
          setSseHeaders(reply.code(200))
            .header("cache-control", "no-cache, no-transform")
            .header("connection", "keep-alive")
            .header("x-accel-buffering", "no");

          if (surface.copilotStreamTranslator) {
            return reply.send(
              Readable.from(
                surface.copilotStreamTranslator(handle, copilotModel.id, copilotOpts),
              ),
            );
          }
          // Chat Completions surface: forward the synthesized chat.completion.chunk
          // pivot frames raw.
          return reply.send(
            Readable.from(createCopilotChatCompletionStream(handle, copilotModel.id)),
          );
        }

        const copilotResponse = await collectCopilotCompletion(handle, copilotModel.id);
        return reply.code(200).send(
          translators.responseFromCanonical(copilotResponse, copilotOpts),
        );
      }

      // --- Resolve target (chain or direct model) -------------------------
      const selectedTarget = resolveModel(ctx.config, requestedModel);

      if (isChainDescriptor(selectedTarget)) {
        const chain = selectedTarget.chain;
        ensureChainRuntimeReady(chain);
        ensureChainRequestCompatibility(chain, stream, requestUsesTools(parsedRequest));

        const translators = surface.translatorsFor("chat-completions");
        // Chains speak the Chat-Completions pivot internally in v1 (the
        // inter-member handoff is CC-shaped), so the `"chat-completions"`
        // translator entry produces a `ChatCompletionRequest`; narrow from the
        // widened `unknown` here.
        const upstreamRequest = translators.requestToCanonical(
          { ...parsedRequest, model: chain.name },
          chain.name,
        ) as ChatCompletionRequest;
        const chainModel = `chain-${chain.name}`;
        const chainOpts = surface.buildTranslationOptions?.(parsedRequest, chainModel) ?? { model: chainModel };

        setChainResponseHeaders(reply, chain);

        if (stream) {
          setSseHeaders(reply.code(200))
            .header("cache-control", "no-cache, no-transform")
            .header("connection", "keep-alive")
            .header("x-accel-buffering", "no");

          const disconnectController = new AbortController();
          request.raw.once("close", () => disconnectController.abort());
          return reply.send(
            Readable.from(
              translators.streamFromCanonical(
                createReadableStreamFromAsyncIterable(
                  executeChainStream({
                    descriptor: selectedTarget,
                    upstreamRequest,
                    // Chains speak the Chat-Completions pivot internally in v1
                    // (the inter-member handoff is CC-shaped), so the chain
                    // executor's `transportFactory` is typed
                    // `=> ChatCompletionsTransport`. `ctx.getClient` is widened to
                    // `UpstreamTransport`; a chain member's direct upstream call
                    // uses the member's own surface, but for v1 a chain member
                    // resolves to a `ChatCompletionsClient` (default surface).
                    transportFactory: (model, settings) =>
                      ctx.getClient(model.modelConfig, settings) as ChatCompletionsTransport,
                    gatewayTimeoutMs: ctx.config.requestTimeoutMs,
                    gatewayMaxRetries: ctx.config.maxRetries,
                    disconnectSignal: disconnectController.signal,
                    logger: log,
                  }),
                ),
                chainOpts,
              ),
            ),
          );
        }

        const upstreamResponse = await executeChain({
          descriptor: selectedTarget,
          upstreamRequest,
          transportFactory: (model, settings) =>
            ctx.getClient(model.modelConfig, settings) as ChatCompletionsTransport,
          gatewayTimeoutMs: ctx.config.requestTimeoutMs,
          gatewayMaxRetries: ctx.config.maxRetries,
          logger: log,
        });
        return reply.code(200).send(
          translators.responseFromCanonical(upstreamResponse, chainOpts),
        );
      }

      // --- Direct-model branch --------------------------------------------
      const selectedModel = selectedTarget;
      ensureModelRuntimeReady(selectedModel);
      ensureModelActive(selectedModel);

      // Responses-only unknown-field policy (hook absent on other surfaces).
      surface.handleUnknownFields?.(selectedModel, request.body, ctx.unknownFieldCounters, log, request.id);

      const supportsStreaming = selectedModel.supportsStreaming;
      const supportsTools = selectedModel.supportsTools;

      if (stream && !supportsStreaming) {
        throw new RouteError(
          400,
          `Model \`${selectedModel.name}\` does not support streaming.`,
        );
      }

      if (requestUsesTools(parsedRequest) && !supportsTools) {
        throw new RouteError(
          400,
          `Model \`${selectedModel.name}\` does not support tools.`,
        );
      }

      log.debug(
        {
          requestId: request.id,
          publicModel: selectedModel.name,
          upstreamModel: selectedModel.upstreamModel,
          upstreamBaseUrl: selectedModel.baseUrl,
        },
        `Selected upstream target for ${surface.format} request.`,
      );

      const translators = surface.translatorsFor(selectedModel.upstreamSurface);
      const upstreamRequest = translators.requestToCanonical(
        { ...parsedRequest, model: selectedModel.upstreamModel },
        selectedModel.upstreamModel,
      );
      const modelOpts = surface.buildTranslationOptions?.(parsedRequest, selectedModel.name) ?? { model: selectedModel.name };
      // Resolve the client surface: the native upstream surface, unless the
      // surface strategy declares a pivot fallback for this
      // (client × upstream) pair (the four cross-family pairs in v1), in which
      // case the client is a `ChatCompletionsClient` paired with the pivot
      // translators. `getClient` keys by `upstreamSurface`, so override the
      // model's surface to the resolved one for this call only.
      const clientSurface = surface.resolveClientSurface?.(selectedModel.upstreamSurface) ?? selectedModel.upstreamSurface;
      // §9.1 / §9.2: a cross-family pivot fallback is taken iff the resolved
      // client surface differs from the model's declared upstream surface (a
      // `resolveClientSurface` override fired for a responses/anthropic-messages
      // model pivoted to chat-completions). The fallback is no longer silent in
      // v1: emit a `log.warn` and an always-on `x-pivot-fallback: true` response
      // header so operators can see the native path was skipped. Wired before
      // the `if (stream)` branch so both the streaming and non-streaming paths
      // carry the signal. The header going quiet is the v2 migration marker
      // (cross-family pairs become native once direct translators land).
      if (clientSurface !== selectedModel.upstreamSurface) {
        log.warn(
          {
            requestId: request.id,
            clientSurface: surface.format,
            declaredUpstreamSurface: selectedModel.upstreamSurface,
            resolvedSurface: clientSurface,
            publicModel: selectedModel.name,
          },
          "Cross-family pivot fallback taken: native path skipped, routing through chat-completions pivot.",
        );
        reply.header("x-pivot-fallback", "true");
      }
      const client = ctx.getClient(
        clientSurface === selectedModel.upstreamSurface
          ? selectedModel
          : { ...selectedModel, upstreamSurface: clientSurface },
      );
      const timeoutMs = ctx.config.requestTimeoutMs;

      if (stream) {
        log.info(
          {
            requestId: request.id,
            publicModel: selectedModel.name,
          },
          `Proxying streaming ${surface.format} request upstream.`,
        );
        const { controller: disconnectController, arm: armDisconnect } =
          createUpstreamDisconnectController(request);

        try {
          const upstreamStream = await client.createCompletionStream(
            upstreamRequest,
            request.id,
            {
              timeoutMs,
              signal: disconnectController.signal,
              abortController: disconnectController,
            },
          );
          armDisconnect();

          setSseHeaders(reply.code(200))
            .header("cache-control", "no-cache, no-transform")
            .header("connection", "keep-alive")
            .header("x-accel-buffering", "no");

          return reply.send(
            Readable.from(translators.streamFromCanonical(upstreamStream, modelOpts)),
          );
        } catch (error) {
          if (!(error instanceof UpstreamHttpError) || error.statusCode !== 406 || !surface.onStream406) {
            throw error;
          }

          // Task 4.5: the Anthropic 406 streaming fallback is gated at the call
          // site on the model's resolved upstream surface being `"chat-completions"`.
          // The hook is an Anthropic-client-surface property that retries non-stream
          // through a Chat-Completions transport and translates the CC response
          // back to Anthropic — it only applies when the model's native upstream
          // IS Chat Completions (a 406 arises from the streaming `Accept` header
          // the Chat-Completions pivot path sends). For an `anthropic-messages`-
          // native model the `MessagesClient` does not send that header, so a 406
          // on that path is a genuine upstream error surfaced as-is — the hook is
          // never reached. `parseUpstreamSurface` normalizes undefined/unrecognized
          // values to the `"chat-completions"` default, so a model with no explicit
          // surface (the pre-feature default) still gets the fallback. No hook
          // signature change; the guard is the call-site `if` the spec (D6)
          // mandates, narrowing the cast below to the pivot path where the
          // transport is provably a `ChatCompletionsTransport` and the request
          // provably a `ChatCompletionRequest`.
          if (parseUpstreamSurface(selectedModel.upstreamSurface) !== "chat-completions") {
            throw error;
          }

          log.info(
            {
              requestId: request.id,
              publicModel: selectedModel.name,
              upstreamStatusCode: error.statusCode,
            },
            "Upstream rejected streaming Accept header; falling back to non-stream completion for Anthropic request.",
          );

          return surface.onStream406({
            client: client as ChatCompletionsTransport,
            upstreamRequest: upstreamRequest as ChatCompletionRequest,
            requestId: request.id,
            model: selectedModel.name,
            timeoutMs,
            reply,
          });
        }
      }

      log.info(
        {
          requestId: request.id,
          publicModel: selectedModel.name,
        },
        `Proxying non-stream ${surface.format} request upstream.`,
      );
      const upstreamResponse = await client.createCompletion(upstreamRequest, request.id, {
        timeoutMs,
      });
      // `upstreamResponse` is `unknown` (the widened cache boundary type). The
      // surface's `responseFromCanonical` accepts `unknown` and narrows to the
      // native response shape its translator pair expects — the surface strategy
      // is the single authority for which native response type pairs with which
      // `(client × upstream)` cell, so no cast is needed here.
      return reply.code(200).send(
        translators.responseFromCanonical(upstreamResponse, modelOpts),
      );
    } catch (error) {
      return sendRouteError(reply, error, log, surface.format, request.id);
    }
  }

  return { handle };
}



