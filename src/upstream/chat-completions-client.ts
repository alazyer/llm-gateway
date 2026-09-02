import type { ChatCompletionRequest, ChatCompletionResponse } from "../contracts.js";
import OpenAI, { APIError, APIConnectionTimeoutError } from "openai";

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
  }

  public async createCompletion(
    request: ChatCompletionRequest,
    requestId?: string,
    options?: PerRequestOptions,
  ): Promise<ChatCompletionResponse> {
    const requestOptions = this.resolveRequestOptions(options);
    this.applyRequestId(requestOptions, requestId);
    try {
      const response = await this.client.chat.completions.create(
        request as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
        requestOptions,
      );

      return response as unknown as ChatCompletionResponse;
    } catch (error) {
      throw this.toUpstreamError(error, request, false);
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

    const requestOptions = this.resolveRequestOptions(options);
    this.applyRequestId(requestOptions, requestId);
    try {
      const stream = await this.client.chat.completions.create(
        streamingRequest as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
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
   * Attach the gateway request id as an `X-Request-ID` header on the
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
    request: ChatCompletionRequest,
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
    // responses. Detect via `instanceof` (the class is exported from `openai`),
    // falling back to `constructor.name` if the class identity is lost across
    // SDK/module boundaries — consistent with the existing `constructor.name`
    // usage in the generic branch below.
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
        "Upstream /chat/completions request timed out.",
      );
      return new UpstreamTimeoutError(JSON.stringify({ message }));
    }

    if (error instanceof APIError) {
      // The SDK sets `error.name` unreliably (often "Error"), so use
      // `constructor.name` to preserve the concrete type — e.g.
      // APIConnectionTimeoutError / APIConnectionError — which callers use to
      // distinguish connection failures (timeout vs. unreachable) from real
      // upstream HTTP responses.
      const errorTypeName = error.constructor.name;
      this.logger?.warn(
        {
          model: request.model,
          stream,
          statusCode: error.status,
          statusText: errorTypeName,
        },
        "Upstream /chat/completions returned a non-success response.",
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
      "Failed to reach upstream /chat/completions.",
    );

    return new Error(
      `Failed to reach upstream /chat/completions endpoint: ${toErrorMessage(error)}`,
    );
  }
}
