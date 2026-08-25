import type { ChatCompletionRequest, ChatCompletionResponse } from "../contracts.js";
import OpenAI, { APIError, APIConnectionTimeoutError } from "openai";

interface LoggerLike {
  debug(context: unknown, message?: string): void;
  info(context: unknown, message?: string): void;
  warn(context: unknown, message?: string): void;
  error(context: unknown, message?: string): void;
}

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
 * Per-call overrides applied to a single `createCompletion` /
 * `createCompletionStream` invocation. A field that is `undefined` falls back
 * to the client's instance-level default; if that is also unset, the OpenAI
 * SDK's built-in default applies.
 */
export interface PerRequestOptions {
  timeoutMs?: number;
  maxRetries?: number;
  /**
   * Optional `AbortSignal` forwarded to the OpenAI SDK `RequestOptions.signal`
   * (aborting the upstream `fetch`) and into `createSseReadableStream` (so the
   * watchdog and consumer loop observe abort). Used to abort upstream when the
   * downstream client disconnects.
   */
  signal?: AbortSignal;
  /**
   * The `AbortController` owning `signal`. Provided ONLY on streaming calls so
   * the in-stream watchdog can `abort()` the upstream fetch to unblock a true
   * stall (a `for await` parked in `.next()` with no chunk arriving is only
   * unblockable by aborting the underlying fetch). Not forwarded to the SDK —
   * `signal` already is. Optional: a route may pass `signal` alone; then the
   * watchdog still surfaces 504 via `controller.error()` but cannot release the
   * parked input iterator until the stream ends naturally.
   */
  abortController?: AbortController;
}

export interface ChatCompletionsTransport {
  createCompletion(request: ChatCompletionRequest, requestId?: string, options?: PerRequestOptions): Promise<ChatCompletionResponse>;
  createCompletionStream(request: ChatCompletionRequest, requestId?: string, options?: PerRequestOptions): Promise<ReadableStream<Uint8Array>>;
}

export class UpstreamHttpError extends Error {
  public readonly statusCode: number;
  public readonly statusText: string;
  public readonly body: string;

  public constructor(statusCode: number, statusText: string, body: string) {
    super(`Upstream /chat/completions request failed with ${statusCode} ${statusText}.`);
    this.name = "UpstreamHttpError";
    this.statusCode = statusCode;
    this.statusText = statusText;
    this.body = body;
  }
}

/**
 * Raised when an upstream request times out — either the OpenAI SDK's
 * per-call `timeout` fires on the initial fetch
 * (`APIConnectionTimeoutError`), or the in-stream watchdog detects a
 * first-chunk / inter-chunk stall. A subclass of `UpstreamHttpError` so the
 * existing `sendError` / `sendAnthropicError` / `sendOpenAiError` branches
 * (which render `error.statusCode`) produce a 504 response with no per-route
 * error-path changes. The `statusText` is the stable label
 * `"Upstream Timeout"` (NOT the SDK's `constructor.name`), which is what
 * ai-chat's `isConnectionFailure` string gate keys off — after this change a
 * timeout no longer matches that gate and passes through as 504.
 */
export class UpstreamTimeoutError extends UpstreamHttpError {
  public constructor(body: string) {
    super(504, "Upstream Timeout", body);
    this.name = "UpstreamTimeoutError";
  }
}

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

function createSseReadableStream(
  stream: AsyncIterable<unknown>,
  opts?: { timeoutMs?: number; abortSignal?: AbortSignal; abortController?: AbortController },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const timeoutMs = opts?.timeoutMs;
  const abortSignal = opts?.abortSignal;
  const abortController = opts?.abortController;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      // Stream-stall watchdog (streaming-only). Arms a `setTimeout` deadline
      // before the loop (first-chunk deadline) and resets it on each received
      // chunk (inter-chunk stall detector).
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      // Set by the watchdog timer when the deadline fires. Guards the
      // partial-delta `catch` below so a late abort-driven throw (after the
      // watchdog already aborted the fetch to unblock `.next()`) is NOT
      // converted into a graceful error frame — 504 has already surfaced.
      let stalled = false;
      // True once the controller has been errored or closed, so the timer
      // and abort listener are idempotent and never touch a finished stream.
      let finished = false;

      const clearWatchdog = (): void => {
        if (watchdog !== undefined) {
          clearTimeout(watchdog);
          watchdog = undefined;
        }
      };

      const armWatchdog = (): void => {
        if (timeoutMs === undefined) {
          return;
        }
        clearWatchdog();
        watchdog = setTimeout(() => {
          if (finished) {
            return;
          }
          // LOAD-BEARING control-flow ordering (spec D2): the stall MUST
          // surface as a `ReadableStream` error that the route's `catch`
          // receives and routes through `sendError` → 504. Calling
          // `controller.error(...)` here — directly from the timer callback,
          // OUTSIDE the partial-delta `try/catch` below — bypasses the catch
          // that would otherwise swallow the stall into a graceful error
          // frame + `[DONE]` + `controller.close()` and never surface 504.
          stalled = true;
          finished = true;
          controller.error(
            new UpstreamTimeoutError(
              JSON.stringify({ message: "Stream stalled: no chunk received within the timeout." }),
            ),
          );
          // Abort the upstream fetch so the SDK iterator's pending `.next()`
          // rejects and the `for await` unblocks into the catch (which sees
          // `stalled === true` and does NOT emit a partial-delta frame on top
          // of the already-surfaced 504). A true stall leaves the loop parked
          // in `.next()` with no chunk arriving; aborting the fetch is the only
          // way to release it. If no controller is available the output stream
          // is already errored, so the downstream consumer observes 504 on its
          // next read regardless — but the parked input iterator lingers.
          if (abortController && !abortController.signal.aborted) {
            abortController.abort();
          }
        }, timeoutMs);
      };

      // Observe client-disconnect abort: clear the watchdog so we don't
      // double-fire. A disconnect is NOT a timeout — it MUST NOT surface 504.
      // The abort unblocks `.next()` into the catch, which closes cleanly.
      const onAbort = (): void => {
        clearWatchdog();
      };
      if (abortSignal) {
        if (abortSignal.aborted) {
          controller.close();
          return;
        }
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        armWatchdog();
        for await (const chunk of stream) {
          if (stalled) {
            break;
          }
          // Received a chunk — reset the inter-chunk stall deadline.
          clearWatchdog();
          if (abortSignal?.aborted) {
            break;
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          armWatchdog();
        }

        if (stalled || finished) {
          // Already errored by the watchdog — do not enqueue `[DONE]`/close.
          return;
        }

        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        finished = true;
        controller.close();
      } catch (error) {
        if (stalled || finished) {
          // The watchdog already surfaced 504 via `controller.error` — a late
          // abort-driven throw reaching here must NOT be converted into a
          // partial-delta error frame (that would mask the 504).
          return;
        }
        // Genuine mid-stream SDK throw (e.g. a chunk carrying an `error`
        // object, or an abort-driven throw from a client disconnect). For a
        // client disconnect this is acceptable — the client is gone, the
        // upstream fetch is already aborted; closing cleanly here is fine and
        // MUST NOT surface as 504.
        const errorFrame = toStreamErrorFrame(error);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(errorFrame)}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        finished = true;
        controller.close();
      } finally {
        clearWatchdog();
        if (abortSignal) {
          abortSignal.removeEventListener("abort", onAbort);
        }
      }
    },
  });
}

function toStreamErrorFrame(error: unknown): { error: { code: string; message: string } } {
  if (error instanceof APIError) {
    const message = (error.error as { message?: string } | undefined)?.message ?? error.message;
    return { error: { code: "UPSTREAM_UNAVAILABLE", message } };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { error: { code: "UPSTREAM_UNAVAILABLE", message } };
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
