import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import { randomUUID, createHash } from "node:crypto";

import {
  DEFAULT_COPILOT_PROXY_CONFIG,
  type AppConfig,
  type CopilotProxyConfig,
} from "./config.js";
import { constantTimeEquals } from "./auth-compare.js";
import { extractAuthToken, isAuthSkippedPath, registerAuthHook } from "./auth.js";
import { isAdminPath } from "./auth-utils.js";
import { CopilotProxyTokenStore } from "./copilot-proxy/auth.js";
import { CopilotProxyConnectionRegistry } from "./copilot-proxy/registry.js";
import { registerCopilotProxyWebsocket } from "./copilot-proxy/server.js";
import { registerCorsHook } from "./cors.js";
import { createIpRateLimiter } from "./rate-limit.js";
import { collectMetrics, statusClassFromCode } from "./metrics/collector.js";
import { responsesRoutes } from "./routes/responses.js";
import { adminRoutes } from "./routes/admin.js";
import { adminWorkspacesRoutes } from "./routes/admin-workspaces.js";
import { InMemoryWorkspaceStorage, DbWorkspaceStorage, type WorkspaceStorage } from "./workspace/storage.js";
import { registerWorkspaceContext } from "./workspace/context.js";
import { registerWorkspaceAuth } from "./workspace/auth.js";
import { registerUsageTracking } from "./workspace/usage.js";
import type { ChatCompletionsTransport } from "./upstream/chat-completions-client.js";
import { createUpstreamFetch } from "./upstream/http-agent.js";
import { aiChatRoutes } from "./routes/ai-chat.js";
import { copilotImportRoutes } from "./copilot-import/routes.js";
// `surfaceFromUrl` is the single source of truth for the `surface` metric label
// AND the canonical log-context `surface` field — see `buildRequestLogContext`
// in `routes/request-pipeline.ts`. Imported (not redefined) so log and metric
// surfaces agree byte-for-byte.
import { surfaceFromUrl } from "./shared.js";

export interface CreateAppOptions {
  config: AppConfig;
  client?: ChatCompletionsTransport;
  fetchFn?: typeof fetch;
  copilotProxyRegistry?: CopilotProxyConnectionRegistry;
}

function getCopilotProxyConfig(config: AppConfig): CopilotProxyConfig {
  return config.copilotProxy ?? DEFAULT_COPILOT_PROXY_CONFIG;
}

/**
 * Register the per-IP sliding-window rate limiter as a global `onRequest`
 * hook. Registered only when auth is configured AND `rate_limit_rpm > 0`, so
 * the limiter is active exactly when the data endpoints are authenticated.
 * Runs before the auth hook (429 is cheaper than token validation).
 *
 * Method-first gate: the limiter applies only to POST requests whose URL is
 * not in `isAuthSkippedPath` (the single source of truth for the
 * discovery-exempt set). OPTIONS preflight, GET discovery, and the WebSocket
 * route are excluded. When `rate_limit_rpm` is set but auth is NOT configured,
 * the limiter stays inactive and a startup warning is logged.
 */
function registerRateLimitHook(
  app: FastifyInstance,
  config: AppConfig,
  workspaceStorage?: WorkspaceStorage,
): void {
  const rpm = config.rateLimitRpm ?? 0;
  if (rpm <= 0) {
    return;
  }

  if (!config.gatewayAuthToken && !config.workspace.enabled) {
    app.log.warn(
      "rate_limit_rpm is configured but gateway_auth_token_env is not set; the per-IP rate limiter is inactive because auth is disabled.",
    );
    return;
  }

  const limiter = createIpRateLimiter({
    windowMs: 60_000,
    maxRequests: rpm,
    maxEntries: config.rateLimitMapMaxEntries,
  });

  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    // OPTIONS preflight must stay unauthenticated AND unrate-limited.
    if (request.method === "OPTIONS") {
      return;
    }
    // Method-first gate: only POST data endpoints are limited; GET discovery
    // and other methods pass through regardless of URL.
    if (request.method !== "POST") {
      return;
    }
    if (isAuthSkippedPath(request.url) || isAdminPath(request.url)) {
      return;
    }

    // Key on the verified auth-token identity when authenticated (a truncated
    // SHA-256 hash of the token — the raw token is NEVER stored as a Map key),
    // falling back to `request.ip` when unauthenticated or when a bogus token
    // is supplied so attackers cannot rotate invalid Bearer tokens to bypass
    // per-IP rate limits or evict legitimate entries from the bounded Map.
    const token = extractAuthToken(request);
    let hasVerifiedToken = false;
    if (token) {
      if (config.gatewayAuthToken && constantTimeEquals(token, config.gatewayAuthToken)) {
        hasVerifiedToken = true;
      } else if (config.workspace.enabled && workspaceStorage && token.startsWith("wks_")) {
        const validWorkspaceToken = await workspaceStorage.validateToken(token);
        if (validWorkspaceToken !== undefined) {
          request.workspaceToken = validWorkspaceToken;
          hasVerifiedToken = true;
        }
      }
    }
    const rateLimitKey = hasVerifiedToken && token
      ? createHash("sha256").update(token).digest("hex").slice(0, 16)
      : request.ip;

    const result = limiter.check(rateLimitKey, Date.now());
    if (result.limited) {
      const retryAfter = result.retryAfterSeconds ?? 1;
      const path = request.url.split("?")[0] ?? "";
      const isAnthropic = path === "/v1/messages" || path === "/v1/messages/count_tokens";
      // C7: count the rate-limit hit by surface.
      collectMetrics.rateLimitHits.inc({ surface: surfaceFromUrl(request.url) });
      const body = isAnthropic
        ? {
            type: "error",
            error: {
              type: "rate_limit_error",
              message: "Rate limit exceeded. Please retry later.",
            },
          }
        : {
            error: {
              message: "Rate limit exceeded. Please retry later.",
              type: "rate_limit_error",
            },
          };
      return reply.header("Retry-After", String(retryAfter)).code(429).send(body);
    }
  });
}

/**
 * Fail-closed guard for ALL `/admin/*` routes (GET reads and mutations).
 *
 * Admin is the privileged, reconfigurable surface (it can change upstream URLs,
 * API keys, chain fallback order), so it is fail-closed regardless of the
 * default-open data-endpoint posture:
 *  - no admin or gateway token configured → 401 (authenticate; none configured);
 *  - token configured but caller's token missing/non-matching → 403 (forbidden);
 *  - token configured and matching → allow (validated via constantTimeEquals).
 *
 * Registered before the data-endpoint auth hook so it takes precedence on
 * `/admin/*`; a rejected request short-circuits the lifecycle.
 */
function registerAdminGuard(app: FastifyInstance, config: AppConfig): void {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.method === "OPTIONS") {
      return;
    }

    if (!isAdminPath(request.url)) {
      return;
    }

    const adminToken = config.adminAuthToken ?? config.gatewayAuthToken;
    if (!adminToken) {
      // Fail-closed: authenticate, none configured.
      return reply.code(401).send({
        error: {
          message: "Admin authentication is required. Configure an admin or gateway auth token.",
          type: "authentication_error",
        },
      });
    }

    const providedToken = extractAuthToken(request);
    if (!providedToken || !constantTimeEquals(providedToken, adminToken)) {
      return reply.code(403).send({
        error: {
          message: "Forbidden: admin access requires a valid admin token.",
          type: "authentication_error",
        },
      });
    }
  });
}

export function createApp(options: CreateAppOptions) {
  if (
    options.config.adminAuthToken &&
    options.config.gatewayAuthToken &&
    constantTimeEquals(options.config.adminAuthToken, options.config.gatewayAuthToken)
  ) {
    throw new Error("ADMIN_AUTH_TOKEN must differ from the gateway auth token.");
  }
  const maxBodySizeKb = Number.isFinite(options.config.maxBodySizeKb) && options.config.maxBodySizeKb > 0
    ? options.config.maxBodySizeKb
    : 1024;
  const config: AppConfig = {
    ...options.config,
    maxBodySizeKb,
    healthProbeEnabled: options.config.healthProbeEnabled ?? false,
    metricsEnabled: options.config.metricsEnabled ?? true,
    metricsAuthRequired: options.config.metricsAuthRequired ?? false,
    workspace: options.config.workspace ?? { enabled: false },
    modelChains: options.config.modelChains ?? [],
  };
  const copilotProxyConfig = getCopilotProxyConfig(config);
  const copilotProxyTokenStore = new CopilotProxyTokenStore({
    tokenTtlSeconds: copilotProxyConfig.tokenTtlSeconds,
    maxTokens: copilotProxyConfig.maxTokens,
  });
  // Select the workspace storage backend. DB-backed persistence is opt-in via
  // `WORKSPACE_STORAGE_BACKEND=db`; the default is in-memory (current behavior).
  // The seam is already gated by `config.workspace.enabled` at the registration
  // sites below, so when workspace is disabled no storage is constructed.
  const workspaceStorage =
    config.workspace.enabled && config.workspace.storageBackend === "db"
      ? new DbWorkspaceStorage()
      : new InMemoryWorkspaceStorage();
  const app = Fastify({
    bodyLimit: config.maxBodySizeKb * 1024,
    genReqId: (req) => {
      // Honor an inbound X-Request-ID so callers can correlate end-to-end.
      // Reject anything empty, over 128 chars, or carrying CR/LF control bytes
      // (log-injection prevention) and fall back to a fresh UUID v4 instead.
      const inbound = req.headers["x-request-id"];
      if (
        typeof inbound === "string" &&
        inbound.length > 0 &&
        inbound.length <= 128 &&
        !/[\r\n]/.test(inbound)
      ) {
        return inbound;
      }
      return randomUUID();
    },
    logger: {
      level: config.logLevel,
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers[\"x-api-key\"]",
        "req.headers[\"api-key\"]",
        "req.headers[\"proxy-authorization\"]",
        "res.headers[\"set-cookie\"]",
        "authorization",
        "apiKey",
      ],
    },
  });

  const copilotProxyRegistry =
    options.copilotProxyRegistry ??
    new CopilotProxyConnectionRegistry({
      allowedPrefixes: copilotProxyConfig.allowedPrefixes,
      maxInflightPerConnection: copilotProxyConfig.maxInflightPerConnection,
      logger: app.log,
    });

  if (config.corsOrigin) {
    registerCorsHook(app, config.corsOrigin);
  }

  // In-flight gauge: increment on request entry, decrement on response. The
  // `dec` lives in the `onSend` hook below so every response path (including
  // 429 short-circuits and errors) decrements exactly once.
  app.addHook("onRequest", async (request: FastifyRequest) => {
    collectMetrics.inFlight.inc({ surface: surfaceFromUrl(request.url) });
  });

  // Global onSend hook (B2 + C4):
  //  - echo X-Request-ID idempotently (set-if-absent — a route that already set
  //    the header wins), so every response — 2xx/4xx/5xx/429 — carries the id;
  //  - increment the request counter by surface / method / status class.
  app.addHook(
    "onSend",
    async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
      const surface = surfaceFromUrl(request.url);
      // In-flight gauge: balanced against the onRequest inc above.
      collectMetrics.inFlight.dec({ surface });
      // B2: echo the request id idempotently (do not overwrite a route-set value).
      if (reply.getHeader("X-Request-ID") === undefined) {
        reply.header("X-Request-ID", request.id);
      }
      // C4: request counter.
      collectMetrics.requestsTotal.inc({
        surface,
        method: request.method,
        status_class: statusClassFromCode(reply.statusCode),
      });
      return payload;
    },
  );

  // Admin guard runs before the rate-limit and data-endpoint auth hooks so that
  // /admin/* is fail-closed (401/403) regardless of the default-open data
  // posture. A rejected admin request short-circuits the lifecycle; an allowed
  // one continues to the standard hooks.
  registerAdminGuard(app, config);

  registerRateLimitHook(app, config, workspaceStorage);

  if (config.workspace.enabled) {
    registerWorkspaceAuth(app, {
      storage: workspaceStorage,
      enabled: true,
      gatewayAuthToken: config.gatewayAuthToken,
    });
    registerWorkspaceContext(app, {
      storage: workspaceStorage,
      enabled: true,
    });
    registerUsageTracking(app, {
      storage: workspaceStorage,
      enabled: true,
    });
  } else if (config.gatewayAuthToken) {
    // When workspace is disabled, use the simpler gateway auth hook
    registerAuthHook(app, config.gatewayAuthToken);
  }

  // C3: Prometheus `/metrics` endpoint. Gated by `metricsEnabled` (default on):
  // when disabled the route is not registered and `GET /metrics` 404s. When
  // `metricsAuthRequired` is true, the handler enforces the gateway auth token
  // (the global auth hook skips `/metrics`, so the gate lives here); when false
  // the endpoint is unauthenticated. The rate-limit hook already early-returns
  // on non-POST methods, so `GET /metrics` is never rate-limited.
  if (config.metricsEnabled) {
    app.get("/metrics", async (request: FastifyRequest, reply: FastifyReply) => {
      if (config.metricsAuthRequired) {
        const providedToken = extractAuthToken(request);
        if (
          !config.gatewayAuthToken ||
          !providedToken ||
          !constantTimeEquals(providedToken, config.gatewayAuthToken)
        ) {
          return reply.code(401).send({
            error: {
              message: "Metrics endpoint authentication is required.",
              type: "authentication_error",
            },
          });
        }
      }
      return reply
        .type("text/plain; version=0.0.4; charset=utf-8")
        .send(await collectMetrics.registry.metrics());
    });
  }

  app.get("/healthz", async (_request, reply) => {
    app.log.debug("Serving health check response.");

    const healthResponse: {
      ok: boolean;
      models: number;
      configured: boolean;
      upstream?: string;
      upstreams?: Array<{ baseUrl: string; status: "reachable" | "unreachable"; latencyMs?: number }>;
    } = {
      ok: true,
      models: config.models.length,
      configured: config.models.length > 0,
    };

    if (config.healthProbeEnabled && config.models.length > 0) {
      // Collect the DISTINCT baseUrls across ALL configured models (one probe
      // per baseUrl, not per model) so a multi-provider gateway probes every
      // provider — not just `models[0]`'s. Dedup preserves insertion order.
      const distinctBaseUrls: string[] = [];
      const seen = new Set<string>();
      for (const model of config.models) {
        if (!seen.has(model.baseUrl)) {
          seen.add(model.baseUrl);
          distinctBaseUrls.push(model.baseUrl);
        }
      }

      const fetchToUse = options.fetchFn ?? fetch;
      const probeResults = await Promise.allSettled(
        distinctBaseUrls.map(async (baseUrl) => {
          const startedAt = Date.now();
          const probeResponse = await fetchToUse(`${baseUrl}/models`, {
            signal: AbortSignal.timeout(5000),
          });
          const latencyMs = Date.now() - startedAt;
          if (probeResponse.ok) {
            return { baseUrl, status: "reachable" as const, latencyMs };
          }
          return { baseUrl, status: "unreachable" as const, latencyMs };
        }),
      );

      const upstreams = probeResults.map((result, index) => {
        const baseUrl = distinctBaseUrls[index]!;
        if (result.status === "fulfilled") {
          return result.value;
        }
        return { baseUrl, status: "unreachable" as const };
      });
      healthResponse.upstreams = upstreams;

      const reachableCount = upstreams.filter((u) => u.status === "reachable").length;
      const total = upstreams.length;
      // Aggregate: "reachable" iff all, "unreachable" iff none, else "degraded".
      const aggregate = reachableCount === total
        ? "reachable"
        : reachableCount === 0
          ? "unreachable"
          : "degraded";
      healthResponse.upstream = aggregate;

      // Quorum: "all" requires every provider reachable; "majority" requires a
      // majority reachable. A failing quorum surfaces ok:false / 503.
      const quorum = config.healthProbeQuorum;
      const quorumMet = quorum === "majority"
        ? reachableCount * 2 > total
        : reachableCount === total;

      if (!quorumMet) {
        return reply.code(503).send({
          ok: false,
          error: "Upstream unreachable.",
          upstream: aggregate,
          upstreams,
        });
      }
    }

    return healthResponse;
  });

  app.post("/api/proxy-token", async (request, reply) => {
    if (!copilotProxyConfig.enabled) {
      return reply.code(403).send({
        error: {
          message: "Copilot proxy is disabled.",
          type: "invalid_request_error",
        },
      });
    }

    if (!config.gatewayAuthToken) {
      return reply.code(403).send({
        error: {
          message: "Gateway auth must be enabled to issue Copilot proxy tokens.",
          type: "authentication_error",
        },
      });
    }

    if (request.workspaceToken) {
      return reply.code(403).send({
        error: {
          message: "Workspace tokens cannot access global Copilot proxy endpoints.",
          type: "permission_error",
        },
      });
    }

    const token = copilotProxyTokenStore.issueToken();
    if (!token) {
      return reply
        .header("Retry-After", "1")
        .code(429)
        .send({
          error: {
            message: "Proxy token cap reached.",
            type: "rate_limit_error",
          },
        });
    }

    return reply.code(201).send(token);
  });

  app.get("/api/channels", async (request, reply) => {
    if (!copilotProxyConfig.enabled) {
      return reply.code(403).send({
        error: {
          message: "Copilot proxy is disabled.",
          type: "invalid_request_error",
        },
      });
    }

    if (!config.gatewayAuthToken) {
      return reply.code(403).send({
        error: {
          message: "Gateway auth must be enabled to access channel information.",
          type: "authentication_error",
        },
      });
    }

    if (request.workspaceToken) {
      return reply.code(403).send({
        error: {
          message: "Workspace tokens cannot access global Copilot proxy endpoints.",
          type: "permission_error",
        },
      });
    }

    return copilotProxyRegistry.getChannelsInfo();
  });

  if (copilotProxyConfig.enabled) {
    void app.register(websocket, {
      options: { maxPayload: copilotProxyConfig.maxPayloadBytes },
    });
    app.after((error) => {
      if (error) {
        throw error;
      }

      registerCopilotProxyWebsocket(app, {
        config: copilotProxyConfig,
        registry: copilotProxyRegistry,
        tokenStore: copilotProxyTokenStore,
      });
    });
  }

  // Shared upstream fetch: caller-supplied `fetchFn` (e2e stub / tests /
  // explicit override) wins verbatim via `??`; otherwise the agent-bound fetch
  // (undici `fetch` + shared `Agent`/`ProxyAgent`) is constructed once and
  // threaded through the `fetchFn` seam. When `options.fetchFn` is set
  // (tests/e2e), `createUpstreamFetch` is never called — the stub path and its
  // no-egress throw are untouched. See `src/upstream/http-agent.ts`.
  const upstreamFetch = options.fetchFn ?? createUpstreamFetch(config);

  const routeOptions: {
    config: AppConfig;
    client?: ChatCompletionsTransport;
    fetchFn?: typeof fetch;
    copilotProxyRegistry?: CopilotProxyConnectionRegistry;
    allowedPrefixes?: readonly string[];
    storage?: import("./workspace/storage.js").WorkspaceStorage;
  } = {
    config,
    copilotProxyRegistry,
    allowedPrefixes: copilotProxyConfig.allowedPrefixes,
    ...(config.workspace.enabled ? { storage: workspaceStorage } : {}),
  };

  if (options.client) {
    routeOptions.client = options.client;
  }

  // Unconditional: `upstreamFetch` is always defined (the `??` precedence lives
  // in the one-liner above). When a caller `fetchFn` is supplied, `upstreamFetch
  // === options.fetchFn`, so behavior is identical to today for the stub path.
  routeOptions.fetchFn = upstreamFetch;

  void app.register(responsesRoutes, routeOptions);
  const aiChatRouteOptions: { config: AppConfig; client?: ChatCompletionsTransport; fetchFn?: typeof fetch; storage?: import("./workspace/storage.js").WorkspaceStorage } = {
    config,
    ...(options.client ? { client: options.client } : {}),
    fetchFn: upstreamFetch,
    ...(config.workspace.enabled ? { storage: workspaceStorage } : {}),
  };
  void app.register(aiChatRoutes, aiChatRouteOptions);
  void app.register(adminRoutes, { config });

  if (config.copilotImport?.enabled) {
    void app.register(copilotImportRoutes, {
      config,
      copilotProxyRegistry,
      allowedPrefixes: copilotProxyConfig.allowedPrefixes,
    });
  }

  if (config.workspace.enabled) {
    void app.register(adminWorkspacesRoutes, {
      storage: workspaceStorage,
      enabled: true,
    });
  }

  return app;
}
