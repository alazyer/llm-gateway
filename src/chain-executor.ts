import type { ChatCompletionRequest, ChatCompletionResponse, ModelChainConfig, ChainModelEntry } from "./contracts.js";
import type { ChatCompletionsTransport } from "./upstream/chat-completions-client.js";
import { UpstreamHttpError } from "./upstream/chat-completions-client.js";
import { GatewayError, UpstreamCircuitOpenError } from "./errors.js";
import { toErrorMessage } from "./shared.js";

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export interface ChainAttempt {
  model: string;
  attemptIndex: number;
  outcome: "success" | "retryable-error" | "non-retryable-error" | "timeout" | "budget-exceeded";
  statusCode?: number | undefined;
  statusText?: string | undefined;
}

export class ChainExhaustedError extends Error {
  public readonly chainName: string;
  public readonly modelsTried: number;
  public readonly attempts: ChainAttempt[];

  public constructor(chainName: string, modelsTried: number, attempts: ChainAttempt[]) {
    super(
      `Chain "${chainName}" exhausted all ${modelsTried} model(s). Every model failed with a retryable error.`,
    );
    this.name = "ChainExhaustedError";
    this.chainName = chainName;
    this.modelsTried = modelsTried;
    this.attempts = attempts;
  }
}

export class ChainBudgetExceededError extends Error {
  public readonly chainName: string;

  public constructor(chainName: string) {
    super(`Chain "${chainName}" exceeded its timeout budget.`);
    this.name = "ChainBudgetExceededError";
    this.chainName = chainName;
  }
}

export class ChainInactiveError extends Error {
  public readonly chainName: string;
  public readonly activeModels: number;
  public readonly totalModels: number;

  public constructor(chainName: string, activeModels: number, totalModels: number) {
    super(
      `Chain "${chainName}" has no active models (${activeModels}/${totalModels} active).`,
    );
    this.name = "ChainInactiveError";
    this.chainName = chainName;
    this.activeModels = activeModels;
    this.totalModels = totalModels;
  }
}

// ---------------------------------------------------------------------------
// Descriptor type
// ---------------------------------------------------------------------------

export interface ChainDescriptor {
  type: "chain";
  chain: ModelChainConfig;
}

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

/**
 * Classifies an error as retryable or non-retryable for chain fallback purposes.
 *
 * Retryable:
 * - UpstreamHttpError with status 429, 502, 503, 504
 * - Timeout / network errors (non-UpstreamHttpError, non-RouteError failures
 *   that originate from the transport layer)
 *
 * Non-retryable:
 * - UpstreamHttpError with any other HTTP status code
 * - RouteError with any status code
 * - Any other error type
 */
export function isRetryableForChain(error: unknown): boolean {
  if (error instanceof UpstreamHttpError) {
    return (
      error.statusCode === 429 ||
      error.statusCode === 502 ||
      error.statusCode === 503 ||
      error.statusCode === 504
    );
  }

  // Circuit-open is retryable: the breaker short-circuited a (likely downed)
  // model WITHOUT consuming the full timeout, so the chain should advance to
  // the next model immediately. This carve-out MUST precede the `GatewayError`
  // fallback below — `UpstreamCircuitOpenError` is a `GatewayError` subclass
  // and would otherwise be classified non-retryable (the cascading-latency fix).
  if (error instanceof UpstreamCircuitOpenError) {
    return true;
  }

  // RouteError (and any GatewayError subclass) is always non-retryable
  // regardless of status code. RouteError is now exported from src/errors.ts,
  // so we classify via instanceof instead of structural duck-typing.
  if (error instanceof GatewayError) {
    return false;
  }

  // Other errors (network, timeout, generic) are considered retryable
  // because they likely represent transient connectivity issues rather
  // than definitive rejections from the upstream provider.
  return true;
}

// ---------------------------------------------------------------------------
// Active model filtering
// ---------------------------------------------------------------------------

/**
 * Filters a chain's model list to only include active models.
 * Returns the filtered list and metadata about active/total counts.
 */
export function filterActiveModels(models: ChainModelEntry[]): {
  activeModels: ChainModelEntry[];
  activeCount: number;
  totalCount: number;
} {
  const activeModels = models.filter((entry) => entry.modelConfig.status !== "inactive");
  return {
    activeModels,
    activeCount: activeModels.length,
    totalCount: models.length,
  };
}

/**
 * Returns true when a chain is degraded (some but not all models are inactive).
 * A chain is degraded when 0 < activeCount < totalCount.
 */
export function isChainDegraded(activeCount: number, totalCount: number): boolean {
  return activeCount > 0 && activeCount < totalCount;
}

// ---------------------------------------------------------------------------
// Settings resolution
// ---------------------------------------------------------------------------

/**
 * Resolves effective timeout and retry settings using 3-level precedence:
 * model-in-chain override → chain-level default → gateway-level default
 */
export function resolveEffectiveSettings(
  entry: ChainModelEntry,
  chain: ModelChainConfig,
  gatewayTimeout: number,
  gatewayRetries: number,
): { timeoutMs: number; maxRetries: number } {
  return {
    timeoutMs: entry.timeoutMs ?? chain.timeoutMs ?? gatewayTimeout,
    maxRetries: entry.maxRetries ?? chain.maxRetries ?? gatewayRetries,
  };
}

// ---------------------------------------------------------------------------
// Non-streaming chain execution
// ---------------------------------------------------------------------------

interface LoggerLike {
  debug(context: unknown, message?: string): void;
  info(context: unknown, message?: string): void;
  warn(context: unknown, message?: string): void;
  error(context: unknown, message?: string): void;
}

export interface ExecuteChainParams {
  descriptor: ChainDescriptor;
  upstreamRequest: ChatCompletionRequest;
  transportFactory: (model: ChainModelEntry, settings: { timeoutMs: number; maxRetries: number }) => ChatCompletionsTransport;
  gatewayTimeoutMs: number;
  gatewayMaxRetries: number;
  logger: LoggerLike;
}

export async function executeChain(params: ExecuteChainParams): Promise<ChatCompletionResponse & { _chainDegraded?: boolean }> {
  const { descriptor, upstreamRequest, transportFactory, gatewayTimeoutMs, gatewayMaxRetries, logger } = params;
  const chain = descriptor.chain;

  // Filter inactive models before execution
  const { activeModels, activeCount, totalCount } = filterActiveModels(chain.models);
  if (activeCount === 0) {
    logger.warn(
      { chain: chain.name, activeCount, totalCount },
      "Chain has no active models — rejecting immediately.",
    );
    throw new ChainInactiveError(chain.name, activeCount, totalCount);
  }

  const degraded = isChainDegraded(activeCount, totalCount);
  if (degraded) {
    logger.info(
      { chain: chain.name, activeCount, totalCount, inactiveModels: chain.models.filter((m) => m.modelConfig.status !== "active").map((m) => m.name) },
      "Chain is degraded — some models are inactive.",
    );
  }

  const chainTimeoutMs = chain.chainTimeoutMs;
  const chainStart = Date.now();
  const attempts: ChainAttempt[] = [];

  for (let i = 0; i < activeModels.length; i++) {
    const entry = activeModels[i]!;
    const attemptIndex = i + 1; // 1-based

    // Check budget before attempting this model
    if (chainTimeoutMs !== undefined) {
      const elapsed = Date.now() - chainStart;
      if (elapsed >= chainTimeoutMs) {
        const attempt: ChainAttempt = {
          model: entry.name,
          attemptIndex,
          outcome: "budget-exceeded",
        };
        attempts.push(attempt);
        logger.info(
          { chain: chain.name, model: entry.name, attemptIndex, outcome: "budget-exceeded", elapsedMs: elapsed },
          "Chain budget exceeded before model attempt.",
        );
        throw new ChainBudgetExceededError(chain.name);
      }
    }

    const settings = resolveEffectiveSettings(entry, chain, gatewayTimeoutMs, gatewayMaxRetries);
    const client = transportFactory(entry, settings);

    try {
      // Build the request with the model's upstream name
      const requestForModel: ChatCompletionRequest = {
        ...upstreamRequest,
        model: entry.modelConfig.upstreamModel,
      };

      const response = await client.createCompletion(requestForModel);

      // Check budget after completion
      if (chainTimeoutMs !== undefined) {
        const elapsed = Date.now() - chainStart;
        if (elapsed >= chainTimeoutMs) {
          const attempt: ChainAttempt = {
            model: entry.name,
            attemptIndex,
            outcome: "budget-exceeded",
          };
          attempts.push(attempt);
          logger.info(
            { chain: chain.name, model: entry.name, attemptIndex, outcome: "budget-exceeded", elapsedMs: elapsed },
            "Chain budget exceeded after model completion (response discarded).",
          );
          throw new ChainBudgetExceededError(chain.name);
        }
      }

      const attempt: ChainAttempt = {
        model: entry.name,
        attemptIndex,
        outcome: "success",
      };
      attempts.push(attempt);
      logger.info(
        { chain: chain.name, model: entry.name, attemptIndex, outcome: "success" },
        "Chain model attempt succeeded.",
      );

      return response;
    } catch (error) {
      const retryable = isRetryableForChain(error);

      let statusCode: number | undefined;
      let statusText: string | undefined;

      if (error instanceof UpstreamHttpError) {
        statusCode = error.statusCode;
        statusText = error.statusText;
      }

      const outcome = retryable ? "retryable-error" : "non-retryable-error";
      const attempt: ChainAttempt = {
        model: entry.name,
        attemptIndex,
        outcome,
        statusCode,
        statusText,
      };
      attempts.push(attempt);

      logger.info(
        {
          chain: chain.name,
          model: entry.name,
          attemptIndex,
          outcome,
          statusCode,
          statusText,
          errorMessage: toErrorMessage(error),
        },
        `Chain model attempt failed with ${outcome}.`,
      );

      if (!retryable) {
        // Non-retryable error: throw immediately, preserving original error
        throw error;
      }

      // Retryable error: advance to next model (loop continues)
    }
  }

  // All active models exhausted with retryable errors
  throw new ChainExhaustedError(chain.name, activeModels.length, attempts);
}

// ---------------------------------------------------------------------------
// Streaming chain execution
// ---------------------------------------------------------------------------

export interface ExecuteChainStreamParams {
  descriptor: ChainDescriptor;
  upstreamRequest: ChatCompletionRequest;
  transportFactory: (model: ChainModelEntry, settings: { timeoutMs: number; maxRetries: number }) => ChatCompletionsTransport;
  gatewayTimeoutMs: number;
  gatewayMaxRetries: number;
  /**
   * Optional signal that aborts when the downstream client disconnects. When
   * provided, each model-attempt creates its own `AbortController` linked to
   * this signal: aborting forwards to the SDK `RequestOptions.signal` (cancels
   * the upstream fetch) AND to `createSseReadableStream` (the watchdog /
   * consumer loop observes abort). On disconnect the reader is cancelled
   * (`reader.cancel()` in the `finally`) and the chain does NOT advance to the
   * next model.
   */
  disconnectSignal?: AbortSignal;
  /**
   * Optional hook invoked once a model attempt's `createCompletionStream` call
   * resolves, allowing callers to defer `request.raw` / `reply.raw` close
   * listeners until after Fastify's request-body consumption close event has
   * already fired.
   */
  onStreamEstablished?: () => void;
  logger: LoggerLike;
}

/**
 * Executes a chain for a streaming request. Returns an async generator
 * yielding SSE event strings.
 *
 * - If a model fails before producing the first SSE chunk (retryable),
 *   advance to the next model.
 * - Once the first SSE chunk from any model is received, commit to that
 *   model and stream all subsequent chunks.
 * - If the stream breaks mid-way, emit an SSE error event with chain name,
 *   model name, and error details; do NOT attempt fallback.
 */
export async function* executeChainStream(
  params: ExecuteChainStreamParams,
): AsyncGenerator<string> {
  const {
    descriptor,
    upstreamRequest,
    transportFactory,
    gatewayTimeoutMs,
    gatewayMaxRetries,
    disconnectSignal,
    onStreamEstablished,
    logger,
  } = params;
  const chain = descriptor.chain;

  // Filter inactive models before execution
  const { activeModels, activeCount, totalCount } = filterActiveModels(chain.models);
  if (activeCount === 0) {
    logger.warn(
      { chain: chain.name, activeCount, totalCount },
      "Chain has no active models — rejecting immediately.",
    );
    throw new ChainInactiveError(chain.name, activeCount, totalCount);
  }

  const degraded = isChainDegraded(activeCount, totalCount);
  if (degraded) {
    logger.info(
      { chain: chain.name, activeCount, totalCount, inactiveModels: chain.models.filter((m) => m.modelConfig.status !== "active").map((m) => m.name) },
      "Chain is degraded — some models are inactive.",
    );
  }

  const chainTimeoutMs = chain.chainTimeoutMs;
  const chainStart = Date.now();

  for (let i = 0; i < activeModels.length; i++) {
    const entry = activeModels[i]!;
    const attemptIndex = i + 1; // 1-based

    // Check budget before attempting this model
    if (chainTimeoutMs !== undefined) {
      const elapsed = Date.now() - chainStart;
      if (elapsed >= chainTimeoutMs) {
        logger.info(
          { chain: chain.name, model: entry.name, attemptIndex, outcome: "budget-exceeded", elapsedMs: elapsed },
          "Chain budget exceeded before streaming model attempt.",
        );
        throw new ChainBudgetExceededError(chain.name);
      }
    }

    const settings = resolveEffectiveSettings(entry, chain, gatewayTimeoutMs, gatewayMaxRetries);
    const client = transportFactory(entry, settings);

    // Build the request with the model's upstream name and stream: true
    const requestForModel: ChatCompletionRequest = {
      ...upstreamRequest,
      model: entry.modelConfig.upstreamModel,
      stream: true,
    };

    // Per-attempt AbortController linked to the downstream disconnect signal.
    // On client disconnect this aborts the upstream fetch (via the SDK
    // RequestOptions.signal) and unblocks the in-loop reader.read() so the
    // `finally` can `reader.cancel()` and the chain does NOT advance.
    let attemptController: AbortController | undefined;
    if (disconnectSignal) {
      attemptController = new AbortController();
      if (disconnectSignal.aborted) {
        attemptController.abort();
      } else {
        disconnectSignal.addEventListener("abort", () => attemptController!.abort(), {
          once: true,
        });
      }
    }
    const attemptOptions = attemptController
      ? { signal: attemptController.signal, abortController: attemptController }
      : undefined;

    let upstreamStream: ReadableStream<Uint8Array>;
    try {
      upstreamStream = await client.createCompletionStream(requestForModel, undefined, attemptOptions);
      onStreamEstablished?.();
    } catch (error) {
      const retryable = isRetryableForChain(error);

      let statusCode: number | undefined;
      let statusText: string | undefined;

      if (error instanceof UpstreamHttpError) {
        statusCode = error.statusCode;
        statusText = error.statusText;
      }

      const outcome = retryable ? "retryable-error" : "non-retryable-error";
      logger.info(
        {
          chain: chain.name,
          model: entry.name,
          attemptIndex,
          outcome,
          statusCode,
          statusText,
          errorMessage: toErrorMessage(error),
        },
        `Chain streaming model attempt failed before first chunk with ${outcome}.`,
      );

      if (!retryable) {
        throw error;
      }

      // Retryable: advance to next model
      continue;
    }

    // We got a stream — commit to this model and yield chunks.
    // If the stream breaks mid-way, emit an SSE error event and stop.
    logger.info(
      { chain: chain.name, model: entry.name, attemptIndex, outcome: "success" },
      "Chain streaming model attempt connected (first chunk pending).",
    );

    let firstChunkReceived = false;
    const reader = upstreamStream.getReader();
    const decoder = new TextDecoder();

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) {
          if (!firstChunkReceived) {
            // Stream ended without producing any data — treat as retryable
            logger.info(
              { chain: chain.name, model: entry.name, attemptIndex, outcome: "retryable-error" },
              "Chain streaming model produced empty stream, advancing to next model.",
            );
            break; // break out of read loop, will continue to next model
          }
          return; // stream completed normally
        }

        firstChunkReceived = true;
        const text = decoder.decode(value, { stream: true });
        yield text;
      }
    } catch (error) {
      if (!firstChunkReceived) {
        // Error before first chunk — retryable or non-retryable
        const retryable = isRetryableForChain(error);

        let statusCode: number | undefined;
        let statusText: string | undefined;
        if (error instanceof UpstreamHttpError) {
          statusCode = error.statusCode;
          statusText = error.statusText;
        }

        const outcome = retryable ? "retryable-error" : "non-retryable-error";
        logger.info(
          {
            chain: chain.name,
            model: entry.name,
            attemptIndex,
            outcome,
            statusCode,
            statusText,
            errorMessage: toErrorMessage(error),
          },
          `Chain streaming model failed before first chunk with ${outcome}.`,
        );

        if (!retryable) {
          throw error;
        }

        // Retryable before first chunk: advance to next model
        continue;
      }

      // Error after first chunk — we are committed to this model.
      // A client disconnect (disconnectSignal aborted) is NOT a provider
      // failure: the client is gone, so do NOT emit an SSE error event or
      // advance to the next model — just stop. The `finally` cancels the
      // upstream reader so provider tokens stop.
      if (disconnectSignal?.aborted) {
        logger.info(
          { chain: chain.name, model: entry.name, attemptIndex, outcome: "client-disconnect" },
          "Chain streaming model aborted after first chunk — downstream client disconnected.",
        );
        return;
      }

      // Genuine mid-stream provider failure — emit SSE error event and stop.
      // Do NOT attempt fallback.
      const errorMessage = toErrorMessage(error);
      logger.error(
        {
          chain: chain.name,
          model: entry.name,
          attemptIndex,
          errorMessage,
        },
        "Chain streaming model failed after first chunk — emitting SSE error event.",
      );

      yield formatSseErrorEvent(chain.name, entry.name, errorMessage);
      return;
    } finally {
      // `reader.cancel()` (not just `releaseLock()`) so the upstream
      // ReadableStream — and thus the provider connection — is released
      // promptly on every exit (normal completion, error, or disconnect
      // abort). On a disconnect the watchdog's abort already parked the
      // SDK iterator; cancelling the reader unblocks it. `cancel()` also
      // releases the lock, so no separate `releaseLock()` is needed.
      await reader.cancel();
    }
  }

  // All active models exhausted with retryable errors
  throw new ChainExhaustedError(chain.name, activeModels.length, []);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Formats an SSE error event for mid-stream failures in chain execution.
 */
function formatSseErrorEvent(chainName: string, modelName: string, errorMessage: string): string {
  const payload = {
    type: "error",
    error: {
      type: "chain_stream_error",
      message: errorMessage,
      chain: chainName,
      model: modelName,
    },
  };
  return `event: error\ndata: ${JSON.stringify(payload)}\n\n`;
}
