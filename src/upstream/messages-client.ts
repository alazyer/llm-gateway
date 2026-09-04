import type { AnthropicMessagesRequest } from "../contracts.js";
import Anthropic, { APIError, APIConnectionTimeoutError } from "@anthropic-ai/sdk";

import {
  type LoggerLike,
  type PerRequestOptions,
  type UpstreamErrorMapper,
  type UpstreamTransport,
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

export interface MessagesClientOptions {
  baseUrl: string;
  apiKey: string;
  fetchFn?: typeof fetch;
  logger?: LoggerLike;
  /**
   * Instance-level default for the maximum number of retries on a transient
   * upstream failure (network error or 5xx). Overridden per-call by
   * `PerRequestOptions.maxRetries`. Defaults to the Anthropic SDK's own
   * default (2) when unset here and on the call.
   */
  maxRetries?: number;
  /**
   * Instance-level default request timeout in milliseconds. Overridden
   * per-call by `PerRequestOptions.timeoutMs`.
   */
  timeoutMs?: number;
  /** Circuit-breaker failure threshold (default 5, from gateway config). */
  circuitBreakerFailureThreshold?: number;
  /** Circuit-breaker cooldown in ms (default 30000, from gateway config). */
  circuitBreakerCooldownMs?: number;
}

/**
 * The non-stream response object returned by the Anthropic Messages API. The
 * Anthropic SDK returns its own `Message` type; the gateway forwards it as-is
 * on the passthrough path (surface == upstream surface) so no re-encoding
 * occurs. Kept permissive (`Record<string, unknown>`) because the response side
 * is byte-for-byte on passthrough — the gateway does not interpret the shape.
 */
export type AnthropicApiResponse = Record<string, unknown>;

/**
 * Native upstream transport for the Anthropic **Messages** surface.
 *
 * Wraps the Anthropic SDK (`new Anthropic({ baseURL, apiKey })`,
 * `client.messages.create()` / `client.messages.stream()`), calling the
 * Messages API at the SDK-resolved `${baseUrl}/v1/messages` path. Injects the
 * gateway request id as an `X-Request-ID` header, maps `APIError`→
 * `UpstreamHttpError` and `APIConnectionTimeoutError`→`UpstreamTimeoutError`
 * via the same `toUpstreamError` pattern as `ChatCompletionsClient`, and reuses
 * `createSseReadableStream` for streaming. Each native transport speaks its own
 * wire format on the upstream `fetch` and does NOT translate to or through the
 * Chat-Completions pivot internally.
 *
 * The Anthropic SDK's `messages.create({ stream: true })` returns a
 * `Stream<RawMessageStreamEvent>` (async-iterable) — the same shape
 * `createSseReadableStream` already consumes for Chat Completions, so the
 * stall-watchdog and client-disconnect abort wiring are reused unchanged.
 */
export class MessagesClient implements UpstreamTransport<AnthropicMessagesRequest, AnthropicApiResponse> {
  private readonly client: Anthropic;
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

  public constructor(options: MessagesClientOptions) {
    const baseUrl = ensureTrailingSlash(options.baseUrl);
    this.client = new Anthropic({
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
      surface: "/v1/messages",
      ...(this.logger !== undefined ? { logger: this.logger } : {}),
      timeoutErrorCtor: APIConnectionTimeoutError,
      apiErrorCtor: APIError,
    });
  }

  /** Build the per-model identity for the circuit breaker. */
  private modelIdentity(request: AnthropicMessagesRequest): ModelIdentity {
    return {
      baseUrl: this.baseUrl,
      upstreamSurface: "anthropic-messages",
      upstreamModel: request.model ?? "unknown",
    };
  }

  public async createCompletion(
    request: AnthropicMessagesRequest,
    requestId?: string,
    options?: PerRequestOptions,
  ): Promise<AnthropicApiResponse> {
    const requestOptions = resolveRequestOptions(options, this.instanceMaxRetries, this.instanceTimeoutMs);
    applyRequestId(requestOptions, requestId);
    const startedAt = nowMillis();
    try {
      const response = await withCircuitBreaker(
        this.modelIdentity(request),
        { failureThreshold: this.breakerFailureThreshold, cooldownMs: this.breakerCooldownMs },
        "/v1/messages",
        this.mapError,
        request,
        false,
        () =>
          // The gateway's `AnthropicMessagesRequest` contract is a structural
          // subset of the SDK's stricter `MessageCreateParams` (the SDK requires
          // fields like `type` on tool input schemas that the gateway's looser
          // contract omits). The request body is forwarded as-is on the
          // passthrough path; cast through `unknown` to the SDK param type —
          // consistent with how `ChatCompletionsClient` bridges its gateway
          // contract to the SDK params.
          this.client.messages.create(
            request as unknown as Anthropic.Messages.MessageCreateParamsNonStreaming,
            requestOptions,
          ),
      );

      const latencyMs = nowMillis() - startedAt;
      this.logger?.info(
        {
          surface: "/v1/messages",
          model: request.model,
          stream: false,
          latencyMs,
          requestId,
        },
        "Upstream non-stream response received.",
      );
      collectMetrics.upstreamLatencyMs.observe(
        { surface: "/v1/messages", model: request.model ?? "unknown", stream: "false" },
        latencyMs,
      );
      return response as unknown as AnthropicApiResponse;
    } catch (error) {
      const latencyMs = nowMillis() - startedAt;
      this.logger?.info(
        {
          surface: "/v1/messages",
          model: request.model,
          stream: false,
          latencyMs,
          requestId,
        },
        "Upstream non-stream request failed.",
      );
      // Already mapped by withCircuitBreaker — rethrow as-is.
      throw error;
    }
  }

  public async createCompletionStream(
    request: AnthropicMessagesRequest,
    requestId?: string,
    options?: PerRequestOptions,
  ): Promise<ReadableStream<Uint8Array>> {
    const streamingRequest: AnthropicMessagesRequest = {
      ...request,
      stream: true,
    };

    this.logger?.info(
      {
        model: request.model,
        stream: true,
      },
      "Calling upstream /v1/messages via Anthropic SDK.",
    );

    const requestOptions = resolveRequestOptions(options, this.instanceMaxRetries, this.instanceTimeoutMs);
    applyRequestId(requestOptions, requestId);
    const dispatchedAt = nowMillis();
    try {
      // The breaker brackets the stream CONNECTION (the `await` that resolves
      // the stream object); mid-stream failures are handled by the watchdog.
      // `messages.create({ stream: true })` returns a `Stream<RawMessageStreamEvent>`
      // — an async-iterable of native Anthropic stream events. Reuse
      // `createSseReadableStream` exactly as Chat Completions does; the watchdog
      // operates on chunk-arrival timing, not chunk content, so it is surface-agnostic.
      const stream = await withCircuitBreaker(
        this.modelIdentity(request),
        { failureThreshold: this.breakerFailureThreshold, cooldownMs: this.breakerCooldownMs },
        "/v1/messages",
        this.mapError,
        request,
        true,
        () =>
          this.client.messages.create(
            streamingRequest as unknown as Anthropic.Messages.MessageCreateParamsStreaming,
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
            surface: "/v1/messages",
            model: request.model,
            stream: true,
            ttfbMs,
            requestId,
          },
          "Upstream stream first byte received.",
        );
        collectMetrics.upstreamLatencyMs.observe(
          { surface: "/v1/messages", model: request.model ?? "unknown", stream: "true" },
          ttfbMs,
        );
      };
      return createSseReadableStream(stream as AsyncIterable<unknown>, streamOpts);
    } catch (error) {
      // Already mapped by withCircuitBreaker — rethrow as-is.
      throw error;
    }
  }

}
