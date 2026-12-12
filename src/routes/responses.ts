import { Readable } from "node:stream";

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";

import type {
  AnthropicMessageResponse,
  AnthropicMessagesRequest,
  ChatCompletionResponse,
  ChatCompletionUsage,
} from "../contracts.js";
import type { AppConfig, GatewayModelConfig } from "../config.js";
import type {
  CopilotProxyConnectionRegistry,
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
} from "../translation/stream.js";
import {
  buildAnthropicRequestFromResponses,
  buildResponsesRequestFromAnthropic,
  streamAnthropicToResponses,
  streamResponsesToAnthropic,
  translateAnthropicResponseToResponses,
  translateResponsesResponseToAnthropic,
} from "../translation/cross-family.js";
import {
  ChatCompletionsClient,
  type PerRequestOptions,
} from "../upstream/chat-completions-client.js";
import { MessagesClient } from "../upstream/messages-client.js";
import { ResponsesClient } from "../upstream/responses-client.js";
import type { UpstreamTransport } from "../upstream/transport.js";
import { setStreamingHeaders } from "../shared.js";
import { sendRouteError } from "./error-senders.js";
import {
  createRequestPipeline,
  handleResponsesUnknownFields,
  resolveModel,
  ensureModelRuntimeReady,
  isChainDescriptor,
  type Surface,
  type UnknownFieldCounters,
} from "./request-pipeline.js";
import { extractUsageFromBody, recordRequestUsage } from "../workspace/usage.js";
import type { WorkspaceStorage } from "../workspace/storage.js";
import {
  buildTranslationOptions,
  getStatusFilter,
  hasAnthropicVersionHeader,
  parseAnthropicMessagesRequest,
  parseChatCompletionsRequest,
  parseResponseRequest,
  wrapFieldErrors,
  type ParsedAnthropicMessagesRequest,
  type ParsedChatCompletionsRequest,
  type ParsedResponseRequest,
} from "./request-parsers.js";
import {
  createAnthropicModelsList,
  createModelsList,
  getAllModelRecords,
} from "./model-records.js";

interface ResponsesRoutesOptions {
  config: AppConfig;
  client?: UpstreamTransport<unknown, unknown>;
  fetchFn?: typeof fetch;
  copilotProxyRegistry?: CopilotProxyConnectionRegistry;
  allowedPrefixes?: readonly string[];
  storage?: WorkspaceStorage;
}

/**
 * Wrap a passthrough `AsyncIterable` so each SSE `data:` line is inspected for a
 * `usage` JSON object. The wrapper yields each chunk unchanged (pure observer)
 * and fires `onUsage` with the final usage seen before the stream ends. Used on
 * identity/diagonal paths where no translator exists to capture usage via the
 * side-channel.
 */
async function* observePassthroughUsage(
  source: AsyncIterable<string | Uint8Array>,
  onUsage?: (usage: ChatCompletionUsage) => void,
): AsyncGenerator<Uint8Array> {
  const decoder = new TextDecoder();
  let buffer = "";
    const parsePassthroughLine = (line: string): void => {
      if (!onUsage) return;
      const trimmed = line.trim();
      if (trimmed.startsWith("data:") && !trimmed.includes("[DONE]")) {
        const data = trimmed.slice(5).trim();
        if (data.length > 0) {
          try {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const usage = extractUsageFromBody(parsed);
            if (usage) {
              onUsage({
                prompt_tokens: usage.promptTokens,
                completion_tokens: usage.completionTokens,
                total_tokens: usage.totalTokens,
              });
            }
          } catch {
            // skip unparseable lines
          }
        }
      }
    };

  for await (const chunk of source) {
    if (onUsage) {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        parsePassthroughLine(line);
      }
    }
    yield chunk as Uint8Array;
  }
  if (onUsage) {
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      parsePassthroughLine(buffer);
    }
  }
}

// `RouteError` (and its `GatewayError` base) live in the shared `src/errors.ts`
// module and are re-exported here for backward compatibility. The class is no
// longer defined locally; see `src/errors.ts`.
export { RouteError, GatewayError } from "../errors.js";
import { RouteError } from "../errors.js";
// Re-export the model-list builders from their canonical home
// (`./model-records.js`) so any external consumer that previously imported them
// from `responses.ts` continues to resolve — following the `RouteError`
// re-export precedent above.
export { createAnthropicModelsList, createModelsList } from "./model-records.js";
import {
  readableStreamToAsyncIterable,
  translateAnthropicStream,
  translateCopilotAnthropicStream,
  translateCopilotResponseStream,
  translateStream,
  translateWithStreamTranslator,
} from "./stream-helpers.js";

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
      circuitBreakerFailureThreshold: number;
      circuitBreakerCooldownMs: number;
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
      circuitBreakerFailureThreshold: options.config.circuitBreakerFailureThreshold,
      circuitBreakerCooldownMs: options.config.circuitBreakerCooldownMs,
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
    ...(options.storage !== undefined ? { storage: options.storage } : {}),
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
          streamFromCanonical: (upstream, _opts, onUsage) =>
            observePassthroughUsage(readableStreamToAsyncIterable(upstream), onUsage),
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
          streamFromCanonical: (upstream, opts, onUsage) =>
            translateStream(upstream, opts, onUsage),
        };
      }

      // `anthropic-messages`: cross-family pair (Responses-client ↔
      // anthropic-messages-upstream) — direct composed translator
      // (Responses→CC→Anthropic), feeding the model's declared native
      // `MessagesClient`. No pivot fallback (v2): the upstream call speaks the
      // model's declared native surface, not a CC-shaped fallback.
      if (upstreamSurface === "anthropic-messages") {
        return {
          requestToCanonical: (parsed, upstreamModel) => {
            // D4 — single two-leg try/catch around the entire composition so a
            // first-leg throw never feeds the second leg outside the try.
            try {
              return buildAnthropicRequestFromResponses(
                { ...parsed, model: upstreamModel },
                { targetUpstreamSurface: upstreamSurface, log },
              );
            } catch (error) {
              if (error instanceof RouteError) throw error; // defensive: neither leg throws RouteError today
              if (error instanceof TranslatorFieldError) {
                throw new RouteError(400, error.message, { field: error.field });
              }
              throw new RouteError(400, error instanceof Error ? error.message : String(error));
            }
          },
          responseFromCanonical: (response, opts) =>
            translateAnthropicResponseToResponses(response as AnthropicMessageResponse, opts),
          streamFromCanonical: (upstream, opts, onUsage) =>
            streamAnthropicToResponses(upstream, opts, onUsage),
        };
      }

      // Default / unrecognized surface (including `undefined`, which
      // `parseUpstreamSurface` normalizes to `chat-completions`): fall back to
      // the chat-completions pivot translators. This preserves the v1 default
      // for any model whose `upstreamSurface` is not explicitly one of the
      // three known surfaces.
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
        streamFromCanonical: (upstream, opts, onUsage) =>
          translateStream(upstream, opts, onUsage),
      };
    },
    buildTranslationOptions: (parsed, publicModel) => buildTranslationOptions(parsed, publicModel, log),
    copilotStreamTranslator: (handle, model, opts, onUsage) =>
      translateCopilotResponseStream(handle, model, opts ?? { model }, onUsage),
    handleUnknownFields: handleResponsesUnknownFields,
    extractUsage: (response) =>
      extractUsageFromBody(response as Record<string, unknown>),
    // §max_input_tokens: route the Responses parsed request to the Anthropic
    // estimator via the established Responses → CC → Anthropic composition
    // (`buildChatCompletionRequest` + `buildAnthropicRequestFromChatCompletion`).
    // The model name is irrelevant to the estimator (it counts `system`/
    // `messages`/`tools`); an empty model satisfies the translator's required
    // `model` field without leaking a real upstream name. Errors from the
    // translators surface as thrown `RouteError`s upstream — but estimation is
    // best-effort, so a translation failure opts the surface out (returns
    // `undefined`) rather than failing the request before the real translation.
    estimateInputTokens: (parsed) => {
      try {
        const cc = buildChatCompletionRequest(
          { ...parsed, model: parsed.model ?? "" },
          { targetUpstreamSurface: "chat-completions", log },
        );
        const anthropic = buildAnthropicRequestFromChatCompletion(cc);
        return estimateAnthropicInputTokens(anthropic);
      } catch {
        return undefined;
      }
    },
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
          streamFromCanonical: (upstream, _opts, onUsage) =>
            observePassthroughUsage(readableStreamToAsyncIterable(upstream), onUsage),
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
          streamFromCanonical: (upstream, ctx, onUsage) =>
            translateAnthropicStream(upstream, ctx, onUsage),
        };
      }

      // `responses`: cross-family pair (anthropic-messages-client ↔
      // responses-upstream) — direct composed translator
      // (Anthropic→CC→Responses), feeding the model's declared native
      // `ResponsesClient`. No pivot fallback (v2): the upstream call speaks
      // the model's declared native surface, not a CC-shaped fallback.
      if (upstreamSurface === "responses") {
        return {
          requestToCanonical: (parsed, upstreamModel) => {
            // D4 — single two-leg try/catch around the entire composition.
            try {
              return buildResponsesRequestFromAnthropic({ ...parsed, model: upstreamModel });
            } catch (error) {
              if (error instanceof RouteError) throw error; // defensive
              if (error instanceof TranslatorFieldError) {
                throw new RouteError(400, error.message, { field: error.field });
              }
              throw new RouteError(400, error instanceof Error ? error.message : String(error));
            }
          },
          responseFromCanonical: (response, ctx) =>
            translateResponsesResponseToAnthropic(response as ResponsesStyleResponse, ctx),
          streamFromCanonical: (upstream, ctx, onUsage) =>
            streamResponsesToAnthropic(upstream, ctx, onUsage),
        };
      }

      // Default / unrecognized surface (including `undefined`, which
      // `parseUpstreamSurface` normalizes to `chat-completions`): fall back to
      // the chat-completions pivot translators. This preserves the v1 default
      // for any model whose `upstreamSurface` is not explicitly one of the
      // three known surfaces.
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
        streamFromCanonical: (upstream, ctx, onUsage) =>
          translateAnthropicStream(upstream, ctx, onUsage),
      };
    },
    copilotStreamTranslator: (handle, model, _opts, onUsage) =>
      translateCopilotAnthropicStream(handle, model, onUsage),
    onStream406: async ({ client, upstreamRequest, requestId, model, timeoutMs, reply }) => {
      const { stream: _stream, ...nonStreamingUpstreamRequest } = upstreamRequest;
      const upstreamResponse = await client.createCompletion(nonStreamingUpstreamRequest, requestId, {
        timeoutMs,
      });
      const anthropicResponse = translateChatCompletionResponseToAnthropic(upstreamResponse, {
        model,
      });

      setStreamingHeaders(reply);

      return reply.send(Readable.from(createAnthropicMessageResponseStream(anthropicResponse)));
    },
    extractUsage: (response) =>
      extractUsageFromBody(response as Record<string, unknown>),
    // §max_input_tokens: the Anthropic surface already speaks the estimator's
    // input shape (`AnthropicMessagesRequest`), so call it directly. The model
    // name is irrelevant to the estimator (it counts `system`/`messages`/
    // `tools`); an empty model satisfies the required `model` field without
    // leaking a real upstream name.
    estimateInputTokens: (parsed) =>
      estimateAnthropicInputTokens({ ...parsed, model: parsed.model ?? "" }),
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
          streamFromCanonical: (upstream, opts, onUsage) => {
            const translator = createChatCompletionFromResponsesStreamTranslator(opts);
            return translateWithStreamTranslator(upstream, translator, onUsage);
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
          streamFromCanonical: (upstream, opts, onUsage) => {
            const translator = createChatCompletionFromAnthropicStreamTranslator(opts);
            return translateWithStreamTranslator(upstream, translator, onUsage);
          },
        };
      }

      // Diagonal / default: `chat-completions` (or any unrecognized value,
      // treated as the chat-completions default per `parseUpstreamSurface`) =
      // identity (passthrough — swap model, forward, return as-is).
      return {
        requestToCanonical: (parsed, upstreamModel) => ({ ...parsed, model: upstreamModel }),
        responseFromCanonical: (response) => response,
        streamFromCanonical: (upstream, _opts, onUsage) =>
          observePassthroughUsage(readableStreamToAsyncIterable(upstream), onUsage),
      };
    },
    extractUsage: (response) =>
      extractUsageFromBody(response as Record<string, unknown>),
    // §max_input_tokens: route the Chat Completions parsed request to the
    // Anthropic estimator via `buildAnthropicRequestFromChatCompletion`. The
    // model name is irrelevant to the estimator; an empty model satisfies the
    // translator's required `model` field. A translation failure opts the
    // surface out (returns `undefined`).
    estimateInputTokens: (parsed) => {
      try {
        const anthropic = buildAnthropicRequestFromChatCompletion(
          { ...parsed, model: parsed.model ?? "" },
        );
        return estimateAnthropicInputTokens(anthropic);
      } catch {
        return undefined;
      }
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
      const selectedTarget = resolveModel(options.config, parsedRequest.model, request.workspaceModelConfig);
      const modelName = isChainDescriptor(selectedTarget)
        ? `chain-${selectedTarget.chain.name}`
        : selectedTarget.name;
      const normalizedRequest: AnthropicMessagesRequest = {
        ...parsedRequest,
        model: modelName,
      };

      const estimatedTokens = estimateAnthropicInputTokens(normalizedRequest);

      if (request.workspace && options.storage) {
        request.usageRecorded = true;
        try {
          await recordRequestUsage(options.storage, request.workspace.id, modelName, "/v1/messages/count_tokens", {
            promptTokens: estimatedTokens,
            completionTokens: 0,
            totalTokens: estimatedTokens,
          });
        } catch (error) {
          log.warn({ requestId: request.id, workspaceId: request.workspace.id, error }, "Usage recording failed.");
        }
      }

      return reply.code(200).send({
        input_tokens: estimatedTokens,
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
