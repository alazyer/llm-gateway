import type { ChatCompletionRequest, ChatCompletionResponse } from "../contracts.js";
import OpenAI, { APIError, APIConnectionTimeoutError } from "openai";

import {
  type LoggerLike,
  type PerRequestOptions,
  type UpstreamErrorMapper,
  type UpstreamTransport,
  UpstreamHttpError,
  UpstreamTimeoutError,
  applyRequestId,
  createSseReadableStream,
  createUpstreamErrorMapper,
  ensureTrailingSlash,
  nowMillis,
  resolveRequestOptions,
  withCircuitBreaker,
} from "./transport.js";
import type { ModelIdentity } from "./circuit-breaker.js";
import { collectMetrics } from "../metrics/collector.js";

// Re-export the shared helpers so existing import sites
// (`app.ts`, `chain-executor.ts`, `ai-chat.ts`, `error-senders.ts`) continue to
// resolve them from this module — behavior-preserving. The canonical home is now
// `transport.ts`; these re-exports keep the import path stable.
export {
  type PerRequestOptions,
  UpstreamHttpError,
  UpstreamTimeoutError,
  type LoggerLike,
  createSseReadableStream,
};

export interface ChatCompletionsClientOptions {
  baseUrl: string;
  apiKey: string;
  fetchFn?: typeof fetch;
  logger?: LoggerLike;
  /**
   * Instance-level default for the maximum number of retries on a transient
   * upstream failure (network error or 5xx). Overridden per-call by
   * `PerRequestOptions.maxRetries`. Defaults to the OpenAI SDK's own default
   * (2) when unset here and on the call.
   */
  maxRetries?: number;
  /**
   * Instance-level default request timeout in milliseconds. Overridden
   * per-call by `PerRequestOptions.timeoutMs`.
   */
  timeoutMs?: number;
  /**
   * Circuit-breaker failure threshold (consecutive transient failures before
   * the per-model breaker opens). Defaults to 5; threaded from the gateway
   * config `circuit_breaker_failure_threshold`.
   */
  circuitBreakerFailureThreshold?: number;
  /**
   * Circuit-breaker cooldown in ms (how long an open breaker short-circuits
   * before allowing a half-open probe). Defaults to 30000; threaded from
   * `circuit_breaker_cooldown_ms`.
   */
  circuitBreakerCooldownMs?: number;
}

/**
 * The chat-completions specialization of {@link UpstreamTransport}. Kept as a
 * named alias (NOT renamed to `UpstreamTransport`) so its 5 existing import
 * sites — `app.ts`, `chain-executor.ts`, `ai-chat.ts`, `responses.ts`,
 * `request-pipeline.ts` — compile unchanged. Only `ctx.getClient` widens its
 * return type to the generalized `UpstreamTransport`.
 */
export type ChatCompletionsTransport = UpstreamTransport<
  ChatCompletionRequest,
  ChatCompletionResponse
>;

export class ChatCompletionsClient implements ChatCompletionsTransport {
  private readonly client: OpenAI;
  private readonly logger: LoggerLike | undefined;
  private readonly instanceMaxRetries: number | undefined;
  private readonly instanceTimeoutMs: number | undefined;
  /** The configured base URL (for the circuit-breaker model identity). */
  private readonly baseUrl: string;
  /** Circuit-breaker settings (failure threshold + cooldown). */
  private readonly breakerFailureThreshold: number;
  private readonly breakerCooldownMs: number;
  /** Surface-specific upstream-error mapper (shared factory in `transport.ts`). */
  private readonly mapError: UpstreamErrorMapper;

  public constructor(options: ChatCompletionsClientOptions) {
    const baseUrl = ensureTrailingSlash(options.baseUrl);
    this.client = new OpenAI({
      baseURL: baseUrl,
      apiKey: options.apiKey,
      fetch: options.fetchFn,
    });
    this.logger = options.logger;
    this.instanceMaxRetries = options.maxRetries;
    this.instanceTimeoutMs = options.timeoutMs;
    this.baseUrl = options.baseUrl;
    this.breakerFailureThreshold = options.circuitBreakerFailureThreshold ?? 5;
    this.breakerCooldownMs = options.circuitBreakerCooldownMs ?? 30000;
    this.mapError = createUpstreamErrorMapper({
      surface: "/v1/chat/completions",
      ...(this.logger !== undefined ? { logger: this.logger } : {}),
      timeoutErrorCtor: APIConnectionTimeoutError,
      apiErrorCtor: APIError,
    });
  }

  /** Build the per-model identity for the circuit breaker. */
  private modelIdentity(request: ChatCompletionRequest): ModelIdentity {
    return {
      baseUrl: this.baseUrl,
      upstreamSurface: "chat-completions",
      upstreamModel: request.model ?? "unknown",
    };
  }

  public async createCompletion(
    request: ChatCompletionRequest,
    requestId?: string,
    options?: PerRequestOptions,
  ): Promise<ChatCompletionResponse> {
    const requestOptions = resolveRequestOptions(options, this.instanceMaxRetries, this.instanceTimeoutMs);
    applyRequestId(requestOptions, requestId);
    // Thread the current request's id into the shared error-mapper log sites
    // (Improvement 5) before the breaker brackets the call.
    this.mapError.setRequestId?.(requestId);
    const startedAt = nowMillis();
    try {
      const response = await withCircuitBreaker(
        this.modelIdentity(request),
        { failureThreshold: this.breakerFailureThreshold, cooldownMs: this.breakerCooldownMs },
        "/v1/chat/completions",
        this.mapError,
        request,
        false,
        () =>
          this.client.chat.completions.create(
            request as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
            requestOptions,
          ),
      );

      const latencyMs = nowMillis() - startedAt;
      this.logger?.info(
        {
          surface: "/v1/chat/completions",
          publicModel: request.model,
          stream: false,
          latencyMs,
          requestId,
        },
        "Upstream non-stream response received.",
      );
      collectMetrics.upstreamLatencyMs.observe(
        { surface: "/v1/chat/completions", model: request.model ?? "unknown", stream: "false" },
        latencyMs,
      );
      return response as unknown as ChatCompletionResponse;
    } catch (error) {
      const latencyMs = nowMillis() - startedAt;
      this.logger?.info(
        {
          surface: "/v1/chat/completions",
          publicModel: request.model,
          stream: false,
          latencyMs,
          requestId,
        },
        "Upstream non-stream request failed.",
      );
      // The error is already mapped (withCircuitBreaker maps via this.mapError),
      // so rethrow as-is — no double mapping / double metric emission.
      throw error;
    }
  }

  public async createCompletionStream(
    request: ChatCompletionRequest,
    requestId?: string,
    options?: PerRequestOptions,
  ): Promise<ReadableStream<Uint8Array>> {
    const streamingRequest: ChatCompletionRequest = {
      ...request,
      stream: true,
    };

    this.logger?.info(
      {
        model: request.model,
        stream: true,
      },
      "Calling upstream /chat/completions via OpenAI SDK.",
    );

    const requestOptions = resolveRequestOptions(options, this.instanceMaxRetries, this.instanceTimeoutMs);
    applyRequestId(requestOptions, requestId);
    // Thread the current request's id into the shared error-mapper log sites
    // (Improvement 5) before the breaker brackets the call.
    this.mapError.setRequestId?.(requestId);
    const dispatchedAt = nowMillis();
    try {
      // The breaker brackets the stream CONNECTION (the `await` that resolves
      // the stream object). A success here means the upstream accepted the
      // streaming request and the SDK returned a stream; mid-stream failures
      // are handled by the watchdog / chain, not the breaker.
      const stream = await withCircuitBreaker(
        this.modelIdentity(request),
        { failureThreshold: this.breakerFailureThreshold, cooldownMs: this.breakerCooldownMs },
        "/v1/chat/completions",
        this.mapError,
        request,
        true,
        () =>
          this.client.chat.completions.create(
            streamingRequest as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
            requestOptions,
          ),
      );

      const streamOpts: { timeoutMs?: number; abortSignal?: AbortSignal; abortController?: AbortController; onFirstChunk?: () => void } = {};
      if (options?.timeoutMs !== undefined) {
        streamOpts.timeoutMs = options.timeoutMs;
      }
      if (options?.signal) {
        streamOpts.abortSignal = options.signal;
      }
      if (options?.abortController) {
        streamOpts.abortController = options.abortController;
      }
      streamOpts.onFirstChunk = () => {
        const ttfbMs = nowMillis() - dispatchedAt;
        this.logger?.info(
          {
            surface: "/v1/chat/completions",
            publicModel: request.model,
            stream: true,
            ttfbMs,
            requestId,
          },
          "Upstream stream first byte received.",
        );
        collectMetrics.upstreamLatencyMs.observe(
          { surface: "/v1/chat/completions", model: request.model ?? "unknown", stream: "true" },
          ttfbMs,
        );
      };
      return createSseReadableStream(stream as AsyncIterable<unknown>, streamOpts);
    } catch (error) {
      // Already mapped by withCircuitBreaker — rethrow as-is (no double
      // mapping / double metric emission).
      throw error;
    }
  }
}
