import { describe, expect, it, vi } from "vitest";

import { createUpstreamFetch, type UpstreamAgentConfig } from "../src/upstream/http-agent.js";
import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A canonical default-on upstream agent config (matches the env defaults). */
function defaultConfig(overrides: Partial<UpstreamAgentConfig> = {}): UpstreamAgentConfig {
  return {
    upstreamKeepaliveTimeoutMs: 1000,
    upstreamKeepaliveMaxConnections: 100,
    ...overrides,
  };
}

/**
 * A spy constructor bag: `Agent` / `ProxyAgent` are `vi.fn` spies that return a
 * sentinel object, and `fetch` is a `vi.fn` returning a stub `Response`. The
 * spies let the tests assert which dispatcher type was constructed, how many
 * times, and that the bound `fetch` was called with `init.dispatcher` set.
 */
function spyDeps() {
  const agentInstance = { __kind: "Agent" as const };
  const proxyAgentInstance = { __kind: "ProxyAgent" as const };
  // `vi.fn` implementations must be regular functions (not arrows) so they can
  // be invoked with `new` — `new deps.Agent(opts)` is how the module constructs
  // the dispatcher. The returned instance is the sentinel above.
  const Agent = vi.fn(function agentCtor() {
    return agentInstance;
  });
  const ProxyAgent = vi.fn(function proxyAgentCtor() {
    return proxyAgentInstance;
  });
  const fetchSpy = vi.fn(
    async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
  );
  return { Agent, ProxyAgent, fetch: fetchSpy, agentInstance, proxyAgentInstance };
}

// A minimal AppConfig for the createApp seam test. Only the fields the app
// constructor touches are needed; the test passes a `fetchFn` so
// `createUpstreamFetch` is never invoked.
const seamConfig: AppConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  upstreamBaseUrl: "https://provider.example/v1",
  requestTimeoutMs: 30_000,
  maxRetries: 0,
  maxBodySizeKb: 1024,
  healthProbeEnabled: false,
  rateLimitRpm: 1,
  circuitBreakerFailureThreshold: 5,
  circuitBreakerCooldownMs: 30_000,
  rateLimitMapMaxEntries: 10_000,
  healthProbeQuorum: "all",
  workspace: { enabled: false },
  models: [
    {
      name: "glm-5.1",
      upstreamModel: "glm-5.1",
      baseUrl: "https://provider.example/v1",
      apiKey: "secret-key",
      apiKeyEnv: "GLM_API_KEY",
      ownedBy: "zhipu",
      created: 1_718_000_000,
      supportsTools: true,
      supportsStreaming: true,
      inputModalities: ["text"],
      outputModalities: ["text"],
      unknownFieldMode: "warn",
      unknownFieldWindowRequests: 100,
      status: "active",
      statusReason: "Loaded from config",
      statusChangedAt: 1_718_000_000,
    },
  ],
  modelChains: [],
  upstreamKeepaliveTimeoutMs: 1000,
  upstreamKeepaliveMaxConnections: 100,
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("createUpstreamFetch", () => {
  describe("default-on / shared singleton", () => {
    it("routes calls through the injected fetch with init.dispatcher set to the constructed Agent", async () => {
      const deps = spyDeps();
      const upstreamFetch = createUpstreamFetch(defaultConfig(), deps);

      // Two calls — the Agent must be constructed once and shared.
      await upstreamFetch("https://provider.example/v1/chat/completions", { method: "POST" });
      await upstreamFetch("https://provider.example/v1/chat/completions", { method: "POST" });

      expect(deps.fetch).toHaveBeenCalledTimes(2);
      // The dispatcher option is present and is the constructed Agent instance.
      const initArg = deps.fetch.mock.calls[0]![1] as { dispatcher?: unknown };
      expect(initArg.dispatcher).toBe(deps.agentInstance);
      // Single shared Agent across both calls (connection reuse via one pool).
      expect(deps.Agent).toHaveBeenCalledTimes(1);
      expect(deps.ProxyAgent).not.toHaveBeenCalled();
    });

    it("passes through the caller's init (merge, not clobber) except dispatcher", async () => {
      const deps = spyDeps();
      const upstreamFetch = createUpstreamFetch(defaultConfig(), deps);

      const headers = { "content-type": "application/json" };
      await upstreamFetch("https://provider.example/v1/chat/completions", {
        method: "POST",
        headers,
        body: '{"model":"g"}',
      });

      expect(deps.fetch).toHaveBeenCalledTimes(1);
      const initArg = deps.fetch.mock.calls[0]![1] as Record<string, unknown>;
      expect(initArg.method).toBe("POST");
      expect(initArg.headers).toBe(headers);
      expect(initArg.body).toBe('{"model":"g"}');
      expect(initArg.dispatcher).toBe(deps.agentInstance);
    });

    it("returns the injected fetch's Response verbatim (no body transform)", async () => {
      const originalBody = { ok: true };
      const deps = spyDeps();
      deps.fetch.mockImplementationOnce(async () =>
        new Response(JSON.stringify(originalBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const upstreamFetch = createUpstreamFetch(defaultConfig(), deps);

      const res = await upstreamFetch("https://provider.example/v1/chat/completions");
      // The wrapper returns the undici/global Response verbatim — same object
      // the injected fetch produced, not a clone or buffered copy.
      expect(res).toBe(await getUnderlyingResponse(deps));
      expect(res.status).toBe(200);
    });
  });

  describe("proxy mode", () => {
    it("constructs a ProxyAgent (not Agent) when upstreamProxyUrl is set", async () => {
      const deps = spyDeps();
      const upstreamFetch = createUpstreamFetch(
        defaultConfig({ upstreamProxyUrl: "http://proxy.example:8080" }),
        deps,
      );

      await upstreamFetch("https://provider.example/v1/chat/completions");

      expect(deps.ProxyAgent).toHaveBeenCalledTimes(1);
      expect(deps.Agent).not.toHaveBeenCalled();
      const initArg = deps.fetch.mock.calls[0]![1] as { dispatcher?: unknown };
      expect(initArg.dispatcher).toBe(deps.proxyAgentInstance);
    });

    it("passes the proxy uri to the ProxyAgent constructor", async () => {
      const deps = spyDeps();
      const upstreamFetch = createUpstreamFetch(
        defaultConfig({ upstreamProxyUrl: "http://proxy.example:8080" }),
        deps,
      );

      await upstreamFetch("https://provider.example/v1/chat/completions");

      const ctorOpts = deps.ProxyAgent.mock.calls[0]![0] as { uri?: string };
      expect(ctorOpts.uri).toBe("http://proxy.example:8080");
    });
  });

  describe("opt-out", () => {
    it("returns the global fetch when upstreamKeepaliveMaxConnections <= 0", () => {
      const deps = spyDeps();
      const upstreamFetch = createUpstreamFetch(
        defaultConfig({ upstreamKeepaliveMaxConnections: 0 }),
        deps,
      );

      expect(upstreamFetch).toBe(globalThis.fetch);
      expect(deps.Agent).not.toHaveBeenCalled();
      expect(deps.ProxyAgent).not.toHaveBeenCalled();
    });

    it("opts out when upstreamKeepaliveMaxConnections is undefined (defensive)", () => {
      const deps = spyDeps();
      const upstreamFetch = createUpstreamFetch(
        defaultConfig({ upstreamKeepaliveMaxConnections: undefined as unknown as number }),
        deps,
      );

      expect(upstreamFetch).toBe(globalThis.fetch);
      expect(deps.Agent).not.toHaveBeenCalled();
    });
  });
});

describe("createApp fetchFn precedence seam", () => {
  it("does not call createUpstreamFetch when a caller fetchFn is supplied (caller override wins)", async () => {
    const createUpstreamFetchSpy = vi
      .spyOn(await import("../src/upstream/http-agent.js"), "createUpstreamFetch")
      .mockReturnValue(vi.fn(async () => new Response("{}")));

    const callerFetch = vi.fn(
      async () =>
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    try {
      const app = createApp({ config: seamConfig, fetchFn: callerFetch });
      // The stub/caller fetchFn must win: createUpstreamFetch is never invoked
      // (the `??` precedence short-circuits on a defined options.fetchFn).
      expect(createUpstreamFetchSpy).not.toHaveBeenCalled();
      await app.close();
    } finally {
      createUpstreamFetchSpy.mockRestore();
    }
  });
});

/**
 * Resolve the Response the spy fetch returned. The wrapper calls the injected
 * fetch and returns its result verbatim, so the first mock call's return value
 * is the exact object the wrapper returned.
 */
async function getUnderlyingResponse(deps: ReturnType<typeof spyDeps>): Promise<Response> {
  const result = await deps.fetch.mock.results[0]!.value;
  return result as Response;
}
