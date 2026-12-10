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

import { Readable } from "node:stream";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type {
  ChatCompletionRequest,
  ChatCompletionUsage,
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
} from "../copilot-proxy/registry.js";
import {
  type ChatCompletionsTransport,
  UpstreamHttpError,
} from "../upstream/chat-completions-client.js";
import type { UpstreamTransport } from "../upstream/transport.js";
import { nowMillis, requestUsesTools, setStreamingHeaders, surfaceFromUrl } from "../shared.js";
import {
  ensureWorkspaceModelAllowed,
  findChain,
  findConfiguredModel,
  ensureModelRuntimeReady as ensureModelRuntimeReadyShared,
  resolveWorkspaceModelAlias,
} from "./model-resolution.js";
import { sendRouteError, type ErrorFormat } from "./error-senders.js";
import { RouteError } from "../errors.js";
import type { WorkspaceModelConfig } from "../workspace/entity.js";
import type { UsageData } from "../workspace/usage.js";
import { recordRequestUsage } from "../workspace/usage.js";
import type { WorkspaceStorage } from "../workspace/storage.js";
import {
  collectCopilotCompletion,
  createCopilotChatCompletionStream,
  dispatchCopilotProxyRequest,
  getCopilotProxyModelOrThrow,
} from "./copilot-proxy-adapter.js";
import { createReadableStreamFromAsyncIterable } from "./stream-helpers.js";

/**
 * Wrap an async iterable so a `finally` callback runs when the generator
 * completes (normally or via throw). Used to record zero-token usage when the
 * stream's `onUsage` callback never fired.
 */
async function* wrapWithFinally<T>(
  source: AsyncIterable<T>,
  onFinally: () => void | Promise<void>,
): AsyncGenerator<T> {
  try {
    for await (const chunk of source) {
      yield chunk;
    }
  } finally {
    await onFinally();
  }
}

/**
 * Observe a raw string stream for SSE `data:` lines containing `usage` JSON.
 * Yields each chunk unchanged (pure observer). Used on the copilot raw path
 * where no translator exists to capture usage via the side-channel.
 */
async function* observeRawStreamUsage(
  source: AsyncIterable<string>,
  onUsage?: (usage: ChatCompletionUsage) => void,
): AsyncGenerator<string> {
  if (!onUsage) {
    yield* source;
    return;
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of source) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let newlineIdx: number;
    while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      const trimmed = line.trim();
      if (trimmed.startsWith("data:") && !trimmed.includes("[DONE]")) {
        const data = trimmed.slice(5).trim();
        if (data.length > 0) {
          try {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            if (parsed.usage && typeof parsed.usage === "object") {
              const u = parsed.usage as Record<string, unknown>;
              const pt = typeof u.prompt_tokens === "number" ? u.prompt_tokens : 0;
              const ct = typeof u.completion_tokens === "number" ? u.completion_tokens : 0;
              const tt = typeof u.total_tokens === "number" ? u.total_tokens : (pt + ct);
              onUsage({ prompt_tokens: pt, completion_tokens: ct, total_tokens: tt });
            }
          } catch {
            // skip unparseable lines
          }
        }
      }
    }
    yield chunk;
  }
}

// Re-export so callers (responses.ts) that previously imported these from the
// route module can still reach them without a second import site.
export { type ErrorFormat } from "./error-senders.js";
export type { UpstreamSurface } from "../config.js";
// Re-export the copilot-proxy adapter symbols that previously lived here, so
// existing import sites of `createCopilotChatCompletionStream` etc. from
// `./request-pipeline.js` continue to resolve.
export {
  createCopilotChatCompletionChunk,
  createCopilotChatCompletionStream,
  getCopilotErrorStatus,
  translateCopilotUsage,
} from "./copilot-proxy-adapter.js";
// Re-export the stream-helper symbols that previously lived here, so existing
// import sites of `createReadableStreamFromAsyncIterable` /
// `readableStreamToAsyncIterable` from `./request-pipeline.js` resolve.
export {
  createReadableStreamFromAsyncIterable,
  readableStreamToAsyncIterable,
} from "./stream-helpers.js";

// ---------------------------------------------------------------------------
// Canonical request-lifecycle log context (Improvement 5 — standardize
// structured request/response log fields). The normalized field set every
// pipeline + transport log site carries, assembled once by
// `buildRequestLogContext` so log queries and `gateway_*` metric queries share
// one vocabulary (field names mirror the metric labels in
// `src/metrics/collector.ts`).
// ---------------------------------------------------------------------------

/**
 * Canonical request-lifecycle log context — the normalized field set every
 * pipeline + transport log site carries. Field names mirror the `gateway_*`
 * metric labels (`src/metrics/collector.ts`) so log and metric queries share
 * one vocabulary. Omit a field when it is genuinely unavailable at a site (do
 * not null-pad) — absence is meaningful.
 */
export interface RequestLogContext {
  /** Inbound request id (echoed as X-Request-ID). Always present. */
  requestId: string;
  /** Gateway surface from `surfaceFromUrl` (`src/shared.js`); mirrors metric `surface` label. */
  surface: string;
  /** HTTP method of the inbound request. */
  method: string;
  /** Inbound request path (URL without query). */
  path: string;
  /** Whether the request asked for streaming. */
  stream: boolean;
  /**
   * Public model name the caller sent (the `model` field). Canonical name —
   * supersedes the ad-hoc `requestedModel` (entry log) and `model` (transport
   * mapper / chat-completions-client).
   */
  publicModel?: string;
  /** Upstream model name the gateway resolves to. Paired with `publicModel`. */
  upstreamModel?: string;
  /** Upstream surface the model targets (`chat-completions`/`responses`/`anthropic-messages`). */
  upstreamSurface?: string;
  /** Coarse status class (`2xx`/`4xx`/`5xx`) via `statusClassFromCode`; on response/error logs. */
  statusClass?: string;
  /** Request wall-clock latency in ms (entry → this log site); where timing is available. */
  latencyMs?: number;
  /** Terminal outcome of this lifecycle event. Mirrors the metric `error_kind` taxonomy. */
  outcome?: "ok" | "upstream_error" | "rate_limited" | "circuit_open" | "pivot_fallback" | "budget_rejected";
  /** The error object/message, on error logs only. */
  error?: unknown;
}

/**
 * Input to {@link buildRequestLogContext} — the pieces already in hand at each
 * log site, assembled into the canonical {@link RequestLogContext}. Optional
 * fields are `| undefined` so callers can pass `x ?? undefined` under
 * `exactOptionalPropertyTypes` without a type error.
 */
export interface RequestLogContextInput {
  requestId: string;
  surface: string;
  method: string;
  path: string;
  stream: boolean;
  publicModel?: string | undefined;
  upstreamModel?: string | undefined;
  upstreamSurface?: string | undefined;
  statusClass?: string | undefined;
  latencyMs?: number | undefined;
  outcome?: RequestLogContext["outcome"] | undefined;
  error?: unknown | undefined;
}

/**
 * Assemble the canonical {@link RequestLogContext} fields from a FastifyRequest
 * plus the resolved model/surface context. Returns a partial object the caller
 * merges into its log call alongside any site-specific extras. Omits undefined
 * fields so absence stays meaningful (a plain object spread would emit the
 * nulls). Pure field assembly — does not log.
 */
export function buildRequestLogContext(input: RequestLogContextInput): RequestLogContext {
  // Strip undefined keys so the emitted record only carries present fields.
  const ctx: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined) ctx[k] = v;
  }
  return ctx as unknown as RequestLogContext;
}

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
    onUsage?: (usage: ChatCompletionUsage) => void,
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
    onUsage?: (usage: ChatCompletionUsage) => void,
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
  /**
   * Extract token usage from the raw upstream response. The pipeline calls
   * this with the raw upstream response before `responseFromCanonical`
   * translation. In v1 all upstreams are `chat-completions` so the response
   * carries CC pivot usage fields (`prompt_tokens`, `completion_tokens`,
   * `total_tokens`).
   */
  extractUsage?: (response: unknown) => UsageData | undefined;
  /**
   * Estimate input tokens for this surface's parsed request, or `undefined`
   * to skip the {@link Surface} budget gate. Used by the direct-model branch
   * to enforce `max_input_tokens` before any upstream call; returning
   * `undefined` opts the surface out (no estimate / skip the gate).
   */
  estimateInputTokens?: (parsed: P) => number | undefined;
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
  storage?: WorkspaceStorage;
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
function createUpstreamDisconnectController(
  request: FastifyRequest,
  reply?: FastifyReply,
): {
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
      if (reply?.raw.destroyed && !reply.raw.writableEnded) {
        controller.abort();
        return;
      }
      // Idempotent: `once` fires at most once, and `abort()` is a no-op after
      // the first call. On normal stream completion the controller is untouched
      // (close fires after the stream is already drained).
      request.raw.once("close", () => controller.abort());
      reply?.raw.once("close", () => {
        if (!reply.raw.writableEnded) {
          controller.abort();
        }
      });
    },
  };
}

export function normalizeOptionalString(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

export function getEffectiveRequestedModel(
  config: AppConfig,
  requestedModel?: string,
  workspaceModelConfig?: WorkspaceModelConfig,
): string | undefined {
  const normalizedModel = normalizeOptionalString(requestedModel);
  const candidate =
    normalizedModel ??
    config.defaultModel ??
    (config.models.length === 1 ? config.models[0]!.name : undefined);

  return candidate ? resolveWorkspaceModelAlias(candidate, workspaceModelConfig) : undefined;
}

async function* prependFirstIteratorResult<T>(
  first: IteratorResult<T>,
  rest: AsyncGenerator<T>,
): AsyncGenerator<T> {
  try {
    if (!first.done) {
      yield first.value;
      yield* rest;
    }
  } finally {
    await rest.return(undefined);
  }
}

function setChainResponseHeaders(reply: FastifyReply, chain: ModelChainConfig): void {
  reply.header("x-chain-model", `chain-${chain.name}`);
  if (chain.status && chain.status !== "active") {
    reply.header("x-chain-status", chain.status);
  }
}

export function isChainDescriptor(result: GatewayModelConfig | ChainDescriptor): result is ChainDescriptor {
  return typeof result === "object" && result !== null && (result as { type?: unknown }).type === "chain";
}

export function resolveModel(
  config: AppConfig,
  requestedModel?: string,
  workspaceModelConfig?: WorkspaceModelConfig,
): GatewayModelConfig | ChainDescriptor {
  const effectiveModel = getEffectiveRequestedModel(config, requestedModel, workspaceModelConfig);
  if (!effectiveModel) {
    throw new RouteError(404, "No model is configured for this request.");
  }

  ensureWorkspaceModelAllowed(
    effectiveModel,
    workspaceModelConfig,
    (message) => new RouteError(403, message, { type: "permission_error" }),
  );

  if (effectiveModel.startsWith("chain-")) {
    const chainName = effectiveModel.slice("chain-".length);
    const chain = findChain(config, chainName);
    if (!chain) {
      throw new RouteError(404, `Chain \`${chainName}\` is not configured.`);
    }

    return { type: "chain", chain };
  }

  const configured = findConfiguredModel(config, effectiveModel);
  if (configured) {
    return configured;
  }

  throw new RouteError(404, `Model \`${effectiveModel}\` is not configured.`);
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
  const activeModels = chain.models.filter((entry) => entry.modelConfig.status !== "inactive");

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
 * Array-accepting record predicate for the Responses unknown-field scan. Unlike
 * the strict `shared.ts` `isRecord` (which rejects arrays), this intentionally
 * ACCEPTS arrays: `Object.keys` over an array yields index strings that never
 * match `RESPONSES_ALLOWED_TOP_LEVEL_FIELDS`, so an array body is treated as "no
 * unknown top-level fields" — unchanged from the original behavior. Renamed from
 * `isRecord` to `isRecordOrArray` so the array-acceptance is explicit at the
 * call site rather than a silent divergence from the strict variant.
 */
export function isRecordOrArray(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function listUnknownResponsesTopLevelFields(body: unknown): string[] {
  if (!isRecordOrArray(body)) {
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

  async function recordUsageFromPipeline<P extends ParsedRequest>(
    request: FastifyRequest,
    surface: Surface<P>,
    upstreamResponse: unknown,
    model: string,
    route: string,
  ): Promise<void> {
    if (!ctx.storage || !request.workspace) return;
    const usage = surface.extractUsage?.(upstreamResponse)
      ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    request.usageRecorded = true;
    try {
      await recordRequestUsage(ctx.storage, request.workspace.id, model, route, usage);
    } catch (error) {
      log.warn(
        {
          ...buildRequestLogContext({
            requestId: request.id,
            surface: surfaceFromUrl(request.url),
            method: request.method,
            path: request.url.split("?")[0] ?? "",
            stream: false,
            publicModel: model,
            outcome: "ok",
          }),
          workspaceId: request.workspace.id,
          error,
        },
        "Usage recording failed.",
      );
    }
  }

  function createStreamingUsageRecorder(
    request: FastifyRequest,
    model: string,
    route: string,
  ): ((usage: ChatCompletionUsage) => void) | undefined {
    if (!ctx.storage || !request.workspace) return undefined;
    request.usageRecorded = true;
    let recorded = false;
    return (usage: ChatCompletionUsage) => {
      if (recorded) return;
      recorded = true;
      void recordRequestUsage(ctx.storage!, request.workspace!.id, model, route, {
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        totalTokens: usage.total_tokens,
      }).catch((error: unknown) => {
        log.warn(
          {
            ...buildRequestLogContext({
              requestId: request.id,
              surface: surfaceFromUrl(request.url),
              method: request.method,
              path: request.url.split("?")[0] ?? "",
              stream: true,
              publicModel: model,
              outcome: "ok",
            }),
            workspaceId: request.workspace!.id,
            error,
          },
          "Usage recording failed.",
        );
      });
    };
  }

  async function recordStreamingUsageFallback(
    request: FastifyRequest,
    model: string,
    route: string,
    recorded: () => boolean,
  ): Promise<void> {
    if (!ctx.storage || !request.workspace) return;
    if (recorded()) return;
    request.usageRecorded = true;
    try {
      await recordRequestUsage(ctx.storage, request.workspace.id, model, route, {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      });
    } catch (error) {
      log.warn(
        {
          ...buildRequestLogContext({
            requestId: request.id,
            surface: surfaceFromUrl(request.url),
            method: request.method,
            path: request.url.split("?")[0] ?? "",
            stream: true,
            publicModel: model,
            outcome: "ok",
          }),
          workspaceId: request.workspace.id,
          error,
        },
        "Usage recording failed.",
      );
    }
  }

  async function handle<P extends ParsedRequest>(
    surface: Surface<P>,
    request: FastifyRequest<{ Body: unknown }>,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    // The resolved public model name — captured in outer scope so the catch's
    // `sendRouteError` call can thread it into `logError` even when the throw
    // happens mid-pipeline (it stays `undefined` until the direct-model branch
    // resolves `selectedModel`, which is correct: an error before resolution
    // has no public model in scope).
    let resolvedPublicModel: string | undefined;
    try {
      const parsedRequest = surface.parse(request.body);
      const stream = parsedRequest.stream ?? false;
      const requestedModel = parsedRequest.model;
      // One `Date.now()` per request — captured at entry so every downstream
      // site can compute `latencyMs = nowMillis() - startedAt` without a second
      // timestamp source. Negligible cost; mirrors the per-request `startedAt`
      // the upstream client already captures (`chat-completions-client.ts:127`).
      const startedAt = nowMillis();
      log.info(
        buildRequestLogContext({
          requestId: request.id,
          surface: surfaceFromUrl(request.url),
          method: request.method,
          path: request.url.split("?")[0] ?? "",
          stream,
          publicModel: requestedModel ?? undefined,
        }),
        `Handling ${surface.format} request.`,
      );

      // --- Copilot-proxy branch -------------------------------------------
      const copilotModel = getCopilotProxyModelOrThrow(ctx, requestedModel, request.workspaceModelConfig);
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
        reply.raw.once("close", () => {
          if (!reply.raw.writableEnded) {
            handle.cancel();
          }
        });
        const copilotOpts = surface.buildTranslationOptions?.(parsedRequest, copilotModel.id) ?? { model: copilotModel.id };

        if (stream) {
          setStreamingHeaders(reply);
          const route = request.url.split("?")[0] ?? "";
          const onUsage = createStreamingUsageRecorder(request, copilotModel.id, route);

          if (surface.copilotStreamTranslator) {
            let recorded = onUsage !== undefined ? false : true;
            const check = onUsage ? () => recorded : () => true;
            const wrappedOnUsage = onUsage
              ? (usage: ChatCompletionUsage) => { recorded = true; onUsage(usage); }
              : undefined;
            return reply.send(
              Readable.from(
                wrapWithFinally(
                  surface.copilotStreamTranslator(handle, copilotModel.id, copilotOpts, wrappedOnUsage),
                  () => recordStreamingUsageFallback(request, copilotModel.id, route, check),
                ),
              ),
            );
          }
          // Chat Completions surface: forward the synthesized chat.completion.chunk
          // pivot frames raw. Wire `onUsage` through a wrapper that flips
          // `rawRecorded` to true once usage has been recorded, so the `finally`
          // fallback's `check` reflects whether the recorder already fired and we
          // never emit a spurious zero-token entry alongside the real one. Mirrors
          // the `copilotStreamTranslator` branch's `recorded`/`check` pattern above.
          let rawRecorded = false;
          const wrappedOnUsage = onUsage
            ? (usage: ChatCompletionUsage) => { rawRecorded = true; onUsage(usage); }
            : undefined;
          return reply.send(
            Readable.from(
              wrapWithFinally(
                observeRawStreamUsage(
                  createCopilotChatCompletionStream(handle, copilotModel.id),
                  wrappedOnUsage,
                ),
                () => recordStreamingUsageFallback(request, copilotModel.id, route, () => rawRecorded),
              ),
            ),
          );
        }

        const copilotResponse = await collectCopilotCompletion(handle, copilotModel.id);
        await recordUsageFromPipeline(request, surface, copilotResponse, copilotModel.id, request.url.split("?")[0] ?? "");
        return reply.code(200).send(
          translators.responseFromCanonical(copilotResponse, copilotOpts),
        );
      }

      // --- Resolve target (chain or direct model) -------------------------
      const selectedTarget = resolveModel(ctx.config, requestedModel, request.workspaceModelConfig);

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
          const route = request.url.split("?")[0] ?? "";
          const onUsage = createStreamingUsageRecorder(request, chainModel, route);
          let recorded = onUsage !== undefined ? false : true;
          const check = onUsage ? () => recorded : () => true;
          const wrappedOnUsage = onUsage
            ? (usage: ChatCompletionUsage) => { recorded = true; onUsage(usage); }
            : undefined;

          const { controller: disconnectController, arm: armDisconnect } =
            createUpstreamDisconnectController(request, reply);
          const chainGenerator = executeChainStream({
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
            onStreamEstablished: armDisconnect,
            logger: log,
          });
          const firstChunk = await chainGenerator.next();

          setStreamingHeaders(reply);
          return reply.send(
            Readable.from(
              wrapWithFinally(
                translators.streamFromCanonical(
                  createReadableStreamFromAsyncIterable(
                    prependFirstIteratorResult(firstChunk, chainGenerator),
                  ),
                  chainOpts,
                  wrappedOnUsage,
                ),
                () => recordStreamingUsageFallback(request, chainModel, route, check),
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
        await recordUsageFromPipeline(request, surface, upstreamResponse, chainModel, request.url.split("?")[0] ?? "");
        return reply.code(200).send(
          translators.responseFromCanonical(upstreamResponse, chainOpts),
        );
      }

      // --- Direct-model branch --------------------------------------------
      const selectedModel = selectedTarget;
      resolvedPublicModel = selectedModel.name;
      ensureModelRuntimeReady(selectedModel);
      ensureModelActive(selectedModel);

      // Responses-only unknown-field policy (hook absent on other surfaces).
      surface.handleUnknownFields?.(selectedModel, request.body, ctx.unknownFieldCounters, log, request.id);

      // §max_input_tokens: reject before any upstream call when the estimated
      // input exceeds the model's context window. The estimate is approximate
      // (char/whitespace heuristic via `estimateAnthropicInputTokens`), surfaced
      // per-surface through the `estimateInputTokens` hook so the pipeline core
      // stays free of any Anthropic-shape knowledge. No-op when the field is
      // absent (`maxInputTokens === null`, the default for any model without it)
      // or `0`, and when the hook is absent (a surface opts out by omitting it
      // or returning `undefined`).
      const budget = selectedModel.maxInputTokens;
      if (budget !== null && budget > 0) {
        const estimate = surface.estimateInputTokens?.(parsedRequest);
        if (estimate !== undefined && estimate > budget) {
          throw new RouteError(
            400,
            `Input length ${estimate} tokens exceeds model \`${selectedModel.name}\` max input tokens (${budget}).`,
            { estimate, max_input_tokens: budget, model: selectedModel.name },
          );
        }
      }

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
          ...buildRequestLogContext({
            requestId: request.id,
            surface: surfaceFromUrl(request.url),
            method: request.method,
            path: request.url.split("?")[0] ?? "",
            stream,
            publicModel: selectedModel.name,
            upstreamModel: selectedModel.upstreamModel,
          }),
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
            ...buildRequestLogContext({
              requestId: request.id,
              surface: surfaceFromUrl(request.url),
              method: request.method,
              path: request.url.split("?")[0] ?? "",
              stream,
              publicModel: selectedModel.name,
              upstreamSurface: selectedModel.upstreamSurface,
              outcome: "pivot_fallback",
            }),
            // Site-specific extras: the client × upstream pair that triggered
            // the fallback. Kept alongside the canonical base.
            clientSurface: surface.format,
            declaredUpstreamSurface: selectedModel.upstreamSurface,
            resolvedSurface: clientSurface,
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
          buildRequestLogContext({
            requestId: request.id,
            surface: surfaceFromUrl(request.url),
            method: request.method,
            path: request.url.split("?")[0] ?? "",
            stream,
            publicModel: selectedModel.name,
            upstreamModel: selectedModel.upstreamModel,
            latencyMs: nowMillis() - startedAt,
          }),
          `Proxying streaming ${surface.format} request upstream.`,
        );
        const { controller: disconnectController, arm: armDisconnect } =
          createUpstreamDisconnectController(request, reply);

        try {
          const upstreamStream = await client.createCompletionStream(
            upstreamRequest,
            request.id,
            {
              timeoutMs,
              maxRetries: ctx.config.maxRetries,
              signal: disconnectController.signal,
              abortController: disconnectController,
            },
          );
          armDisconnect();

          setStreamingHeaders(reply);
          const route = request.url.split("?")[0] ?? "";
          const onUsage = createStreamingUsageRecorder(request, selectedModel.name, route);
          let recorded = onUsage !== undefined ? false : true;
          const check = onUsage ? () => recorded : () => true;
          const wrappedOnUsage = onUsage
            ? (usage: ChatCompletionUsage) => { recorded = true; onUsage(usage); }
            : undefined;

          return reply.send(
            Readable.from(
              wrapWithFinally(
                translators.streamFromCanonical(upstreamStream, modelOpts, wrappedOnUsage),
                () => recordStreamingUsageFallback(request, selectedModel.name, route, check),
              ),
            ),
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
              ...buildRequestLogContext({
                requestId: request.id,
                surface: surfaceFromUrl(request.url),
                method: request.method,
                path: request.url.split("?")[0] ?? "",
                stream,
                publicModel: selectedModel.name,
                outcome: "pivot_fallback",
              }),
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
        buildRequestLogContext({
          requestId: request.id,
          surface: surfaceFromUrl(request.url),
          method: request.method,
          path: request.url.split("?")[0] ?? "",
          stream,
          publicModel: selectedModel.name,
          upstreamModel: selectedModel.upstreamModel,
          latencyMs: nowMillis() - startedAt,
        }),
        `Proxying non-stream ${surface.format} request upstream.`,
      );
      const upstreamResponse = await client.createCompletion(upstreamRequest, request.id, {
        timeoutMs,
        maxRetries: ctx.config.maxRetries,
      });
      await recordUsageFromPipeline(request, surface, upstreamResponse, selectedModel.name, request.url.split("?")[0] ?? "");
      // `upstreamResponse` is `unknown` (the widened cache boundary type). The
      // surface's `responseFromCanonical` accepts `unknown` and narrows to the
      // native response shape its translator pair expects — the surface strategy
      // is the single authority for which native response type pairs with which
      // `(client × upstream)` cell, so no cast is needed here.
      return reply.code(200).send(
        translators.responseFromCanonical(upstreamResponse, modelOpts),
      );
    } catch (error) {
      return sendRouteError(
        reply,
        error,
        log,
        surface.format,
        request.id,
        surfaceFromUrl(request.url),
        resolvedPublicModel,
      );
    }
  }

  return { handle };
}



