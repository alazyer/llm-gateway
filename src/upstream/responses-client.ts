import type { ResponseRequest } from "../contracts.js";
import OpenAI, { APIError, APIConnectionTimeoutError } from "openai";

import {
  type LoggerLike,
  type PerRequestOptions,
  type UpstreamTransport,
  applyRequestId,
  createSseReadableStream,
  createUpstreamErrorMapper,
  ensureTrailingSlash,
  nowMillis,
  resolveRequestOptions,
} from "./transport.js";
import { collectMetrics } from "../metrics/collector.js";

export interface ResponsesClientOptions {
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
}

/**
 * The non-stream response object returned by the Responses API. The OpenAI SDK
 * returns its own `Response` type; the gateway forwards it as-is on the
 * passthrough path (surface == upstream surface) so no re-encoding occurs. It
 * is kept permissive (`Record<string, unknown>`) because the response side is
 * byte-for-byte on passthrough — the gateway does not interpret the shape.
 */
export type ResponsesApiResponse = Record<string, unknown>;

/**
 * Native upstream transport for the OpenAI **Responses** surface.
 *
 * Wraps the OpenAI SDK (`new OpenAI({ baseURL, apiKey })`,
 * `client.responses.create()`), calling the Responses API at the SDK-resolved
 * `${baseUrl}/responses` path. Injects the gateway request id as an
 * `X-Request-ID` header, maps `APIError`→`UpstreamHttpError` and
 * `APIConnectionTimeoutError`→`UpstreamTimeoutError` via the same
 * `toUpstreamError` pattern as `ChatCompletionsClient`, and reuses
 * `createSseReadableStream` for streaming. Each native transport speaks its own
 * wire format on the upstream `fetch` and does NOT translate to or through the
 * Chat-Completions pivot internally.
 */
export class ResponsesClient implements UpstreamTransport<ResponseRequest, ResponsesApiResponse> {
  private readonly client: OpenAI;
  private readonly logger: LoggerLike | undefined;
  private readonly instanceMaxRetries: number | undefined;
  private readonly instanceTimeoutMs: number | undefined;
  /** Surface-specific upstream-error mapper (shared factory in `transport.ts`). */
  private readonly mapError: (error: unknown, request: { model?: string }, stream: boolean) => Error;

  public constructor(options: ResponsesClientOptions) {
    const baseUrl = ensureTrailingSlash(options.baseUrl);
    this.client = new OpenAI({
      baseURL: baseUrl,
      apiKey: options.apiKey,
      fetch: options.fetchFn,
    });
    this.logger = options.logger;
    this.instanceMaxRetries = options.maxRetries;
    this.instanceTimeoutMs = options.timeoutMs;
    this.mapError = createUpstreamErrorMapper({
      surface: "/v1/responses",
      ...(this.logger !== undefined ? { logger: this.logger } : {}),
      timeoutErrorCtor: APIConnectionTimeoutError,
      apiErrorCtor: APIError,
    });
  }

  public async createCompletion(
    request: ResponseRequest,
    requestId?: string,
    options?: PerRequestOptions,
  ): Promise<ResponsesApiResponse> {
    const requestOptions = resolveRequestOptions(options, this.instanceMaxRetries, this.instanceTimeoutMs);
    applyRequestId(requestOptions, requestId);
    const startedAt = nowMillis();
    try {
      // The gateway's `ResponseRequest` contract is a structural subset of the
      // SDK's stricter `ResponseCreateParams` (the SDK requires fields like
      // `strict` on function tools that the gateway's looser contract omits).
      // The request body is forwarded as-is on the passthrough path; cast through
      // `unknown` to the SDK param type — consistent with how `ChatCompletionsClient`
      // bridges its gateway contract to the OpenAI SDK params.
      const response = await this.client.responses.create(
        request as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming,
        requestOptions,
      );

      const latencyMs = nowMillis() - startedAt;
      this.logger?.info(
        {
          surface: "/v1/responses",
          model: request.model,
          stream: false,
          latencyMs,
          requestId,
        },
        "Upstream non-stream response received.",
      );
      collectMetrics.upstreamLatencyMs.observe(
        { surface: "/v1/responses", model: request.model ?? "unknown", stream: "false" },
        latencyMs,
      );
      return response as unknown as ResponsesApiResponse;
    } catch (error) {
      const latencyMs = nowMillis() - startedAt;
      this.logger?.info(
        {
          surface: "/v1/responses",
          model: request.model,
          stream: false,
          latencyMs,
          requestId,
        },
        "Upstream non-stream request failed.",
      );
      throw this.mapError(error, request, false);
    }
  }

  public async createCompletionStream(
    request: ResponseRequest,
    requestId?: string,
    options?: PerRequestOptions,
  ): Promise<ReadableStream<Uint8Array>> {
    const streamingRequest: ResponseRequest = {
      ...request,
      stream: true,
    };

    this.logger?.info(
      {
        model: request.model,
        stream: true,
      },
      "Calling upstream /responses via OpenAI SDK.",
    );

    const requestOptions = resolveRequestOptions(options, this.instanceMaxRetries, this.instanceTimeoutMs);
    applyRequestId(requestOptions, requestId);
    const dispatchedAt = nowMillis();
    try {
      const stream = await this.client.responses.create(
        streamingRequest as unknown as OpenAI.Responses.ResponseCreateParamsStreaming,
        requestOptions,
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
            surface: "/v1/responses",
            model: request.model,
            stream: true,
            ttfbMs,
            requestId,
          },
          "Upstream stream first byte received.",
        );
        collectMetrics.upstreamLatencyMs.observe(
          { surface: "/v1/responses", model: request.model ?? "unknown", stream: "true" },
          ttfbMs,
        );
      };
      return createSseReadableStream(stream as AsyncIterable<unknown>, streamOpts);
    } catch (error) {
      throw this.mapError(error, request, true);
    }
  }

}
