import type { AnthropicMessagesRequest } from "../contracts.js";
import Anthropic, { APIError, APIConnectionTimeoutError } from "@anthropic-ai/sdk";

import {
  type LoggerLike,
  type PerRequestOptions,
  type UpstreamTransport,
  UpstreamHttpError,
  UpstreamTimeoutError,
  createSseReadableStream,
  ensureTrailingSlash,
  toErrorMessage,
} from "./transport.js";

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
 * gateway request id as an `X-Request-Id` header, maps `APIError`→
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
  }

  public async createCompletion(
    request: AnthropicMessagesRequest,
    requestId?: string,
    options?: PerRequestOptions,
  ): Promise<AnthropicApiResponse> {
    const requestOptions = this.resolveRequestOptions(options);
    this.applyRequestId(requestOptions, requestId);
    try {
      // The gateway's `AnthropicMessagesRequest` contract is a structural
      // subset of the SDK's stricter `MessageCreateParams` (the SDK requires
      // fields like `type` on tool input schemas that the gateway's looser
      // contract omits). The request body is forwarded as-is on the passthrough
      // path; cast through `unknown` to the SDK param type — consistent with how
      // `ChatCompletionsClient` bridges its gateway contract to the SDK params.
      const response = await this.client.messages.create(
        request as unknown as Anthropic.Messages.MessageCreateParamsNonStreaming,
        requestOptions,
      );

      return response as unknown as AnthropicApiResponse;
    } catch (error) {
      throw this.toUpstreamError(error, request, false);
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

    const requestOptions = this.resolveRequestOptions(options);
    this.applyRequestId(requestOptions, requestId);
    try {
      // `messages.create({ stream: true })` returns a `Stream<RawMessageStreamEvent>`
      // — an async-iterable of native Anthropic stream events. Reuse
      // `createSseReadableStream` exactly as Chat Completions does; the watchdog
      // operates on chunk-arrival timing, not chunk content, so it is surface-agnostic.
      const stream = await this.client.messages.create(
        streamingRequest as unknown as Anthropic.Messages.MessageCreateParamsStreaming,
        requestOptions,
      );

      const streamOpts: { timeoutMs?: number; abortSignal?: AbortSignal; abortController?: AbortController } = {};
      if (options?.timeoutMs !== undefined) {
        streamOpts.timeoutMs = options.timeoutMs;
      }
      if (options?.signal) {
        streamOpts.abortSignal = options.signal;
      }
      if (options?.abortController) {
        streamOpts.abortController = options.abortController;
      }
      return createSseReadableStream(stream as AsyncIterable<unknown>, streamOpts);
    } catch (error) {
      throw this.toUpstreamError(error, request, true);
    }
  }

  /**
   * Build the SDK per-call `RequestOptions`, resolving each field as:
   * per-request override → instance default → SDK default (omitted).
   */
  private resolveRequestOptions(options?: PerRequestOptions): {
    maxRetries?: number;
    timeout?: number;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } {
    const resolved: {
      maxRetries?: number;
      timeout?: number;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {};
    const maxRetries = options?.maxRetries ?? this.instanceMaxRetries;
    if (maxRetries !== undefined) {
      resolved.maxRetries = maxRetries;
    }
    const timeoutMs = options?.timeoutMs ?? this.instanceTimeoutMs;
    if (timeoutMs !== undefined) {
      resolved.timeout = timeoutMs;
    }
    if (options?.signal) {
      resolved.signal = options.signal;
    }
    return resolved;
  }

  /**
   * Attach the gateway request id as an `X-Request-Id` header on the
   * upstream call so it can be correlated end-to-end. Mutates the resolved
   * options in place; a no-op when no request id is available.
   */
  private applyRequestId(
    requestOptions: { headers?: Record<string, string> },
    requestId?: string,
  ): void {
    if (!requestId) {
      return;
    }
    requestOptions.headers = { ...(requestOptions.headers ?? {}), "X-Request-ID": requestId };
  }

  private toUpstreamError(
    error: unknown,
    request: AnthropicMessagesRequest,
    stream: boolean,
  ): Error {
    // Dedicated timeout branch: the SDK raises APIConnectionTimeoutError when
    // the per-call `RequestOptions.timeout` fires on the initial fetch (and on
    // a non-stream `create()` covering the full response). This branch MUST
    // precede the generic `instanceof APIError` branch below, which would
    // otherwise fall back to `error.status ?? 502` (502, since the SDK sets
    // `status === undefined` on connection errors) — surfacing a timeout as 502
    // instead of the spec-mandated 504. The new branch only adds; it does not
    // modify the generic branch, which continues to handle real upstream HTTP
    // responses. Detect via `instanceof` (the class is exported from
    // `@anthropic-ai/sdk`), falling back to `constructor.name` if the class
    // identity is lost across SDK/module boundaries.
    const isTimeoutError =
      error instanceof APIConnectionTimeoutError ||
      (error instanceof Error && error.constructor.name === "APIConnectionTimeoutError");
    if (isTimeoutError) {
      const message = error instanceof APIError
        ? (error.error as { message?: string } | undefined)?.message ?? error.message
        : error.message;
      this.logger?.warn(
        {
          model: request.model,
          stream,
          statusCode: 504,
          statusText: "Upstream Timeout",
        },
        "Upstream /v1/messages request timed out.",
      );
      return new UpstreamTimeoutError(JSON.stringify({ message }));
    }

    if (error instanceof APIError) {
      // The SDK sets `error.name` unreliably, so use `constructor.name` to
      // preserve the concrete type — e.g. APIConnectionTimeoutError /
      // APIConnectionError — which callers use to distinguish connection
      // failures (timeout vs. unreachable) from real upstream HTTP responses.
      const errorTypeName = error.constructor.name;
      this.logger?.warn(
        {
          model: request.model,
          stream,
          statusCode: error.status,
          statusText: errorTypeName,
        },
        "Upstream /v1/messages returned a non-success response.",
      );

      return new UpstreamHttpError(
        error.status ?? 502,
        errorTypeName,
        JSON.stringify(error.error ?? { message: error.message }),
      );
    }

    this.logger?.error(
      {
        model: request.model,
        stream,
        error: toErrorMessage(error),
      },
      "Failed to reach upstream /v1/messages.",
    );

    return new Error(
      `Failed to reach upstream /v1/messages endpoint: ${toErrorMessage(error)}`,
    );
  }
}
