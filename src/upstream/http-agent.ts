import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";

/**
 * Knobs for the shared upstream HTTP dispatcher. These mirror the three
 * restart-only env vars in {@link AppConfig} (`upstreamKeepaliveTimeoutMs`,
 * `upstreamKeepaliveMaxConnections`, `upstreamProxyUrl`) and are populated by
 * `loadConfig`. They are restart-only — rebuilding the agent mid-flight would
 * orphan in-flight pooled connections (see `docs/plans/upstream-connection-pooling.md`).
 */
export interface UpstreamAgentConfig {
  /** Idle-socket keep-alive timeout for the shared upstream undici Agent (ms). */
  upstreamKeepaliveTimeoutMs: number;
  /** Max keep-alive connections per origin for the shared upstream undici Agent. */
  upstreamKeepaliveMaxConnections: number;
  /** Upstream proxy URL; when set, a `ProxyAgent` replaces the plain `Agent`. */
  upstreamProxyUrl?: string;
}

/**
 * Injectable constructor bag so unit tests can pass spies without module
 * mocking. Production callers omit it and get the real `undici` exports.
 */
export interface UpstreamAgentDeps {
  Agent: typeof Agent;
  ProxyAgent: typeof ProxyAgent;
  fetch: typeof undiciFetch;
}

const defaultDeps: UpstreamAgentDeps = {
  Agent,
  ProxyAgent,
  fetch: undiciFetch,
};

/**
 * Build (once per process) the shared undici dispatcher: a `ProxyAgent` when
 * `upstreamProxyUrl` is set, otherwise a plain `Agent` tuned for keep-alive.
 * Returns the bound `fetch` (undici `fetch` with the dispatcher merged into
 * `init`), compatible with `typeof fetch` so it drops into the existing
 * `fetchFn` seam.
 *
 * The dispatcher is constructed **lazily once** (closure over a let-bound
 * reference) so the three cached native clients share ONE agent across all
 * upstream surfaces — connection reuse is the whole point.
 *
 * When `upstreamKeepaliveMaxConnections <= 0`, returns the global `fetch`
 * unchanged (opt-out escape hatch — no agent, no pooling).
 *
 * The returned wrapper returns the undici `Response` verbatim: no buffering or
 * transform of the body stream — streaming-safe (the SDKs and
 * `createSseReadableStream` consume the `ReadableStream<Uint8Array>` exactly as
 * they do with the global `fetch`). Merge (do not clobber) `init` so a caller's
 * own `dispatcher` — should one ever appear — is respected; the agent is the
 * default, not a force-override.
 */
export function createUpstreamFetch(
  config: UpstreamAgentConfig,
  deps: UpstreamAgentDeps = defaultDeps,
): typeof fetch {
  // Opt-out: no pooling. Return the global `fetch` so callers still work; no
  // agent is constructed. A missing/non-positive `upstreamKeepaliveMaxConnections`
  // (also `undefined`, which older test fixtures built before this field existed
  // may pass) opts out — the `??` `app.ts` seam still short-circuits to a
  // caller `fetchFn` first, so this only runs when no caller override is set.
  if (!config.upstreamKeepaliveMaxConnections || config.upstreamKeepaliveMaxConnections <= 0) {
    return fetch;
  }

  // Lazy process-scoped singleton. Constructed on the first call, shared
  // across every subsequent call so the cached native clients reuse one pool.
  let dispatcher: Agent | ProxyAgent | undefined;

  const getDispatcher = (): Agent | ProxyAgent => {
    if (!dispatcher) {
      const keepAliveTimeout = config.upstreamKeepaliveTimeoutMs;
      if (config.upstreamProxyUrl) {
        dispatcher = new deps.ProxyAgent({
          uri: config.upstreamProxyUrl,
          keepAliveTimeout,
          keepAliveMaxTimeout: keepAliveTimeout,
        });
      } else {
        // `connections` is undici's per-origin pool size cap (the field the
        // plan's `maxKeepAliveConnections` column refers to — undici exposes it
        // as `connections` on `Pool.Options`, not `maxKeepAliveConnections`).
        dispatcher = new deps.Agent({
          keepAliveTimeout,
          keepAliveMaxTimeout: keepAliveTimeout,
          connections: config.upstreamKeepaliveMaxConnections,
        });
      }
    }
    return dispatcher;
  };

  // The wrapper returns the undici `Response` verbatim (a WHATWG `Response`
  // with a `ReadableStream<Uint8Array>` body) — no buffering or transform, so
  // streaming is behavior-preserving. The SDKs consume `.body` / `.ok` /
  // `.status` exactly as they do with the global `fetch`. The casts are
  // type-level only: undici's `Response` / `RequestInfo` are structurally the
  // WHATWG types but their `headers.entries()` iterator / `Request` shape
  // differ slightly from the DOM lib's, so they are not assignable to the
  // global types without routing through `unknown`.
  const upstreamFetch: typeof fetch = (input, init) =>
    deps.fetch(input as unknown as Parameters<typeof deps.fetch>[0], {
      ...(init as unknown as Parameters<typeof deps.fetch>[1]),
      dispatcher: getDispatcher(),
    }) as unknown as Promise<Response>;

  return upstreamFetch;
}
