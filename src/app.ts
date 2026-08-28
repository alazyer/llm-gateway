import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";

import {
  DEFAULT_COPILOT_PROXY_CONFIG,
  type AppConfig,
  type CopilotProxyConfig,
} from "./config.js";
import { constantTimeEquals } from "./auth-compare.js";
import { extractAuthToken, isAuthSkippedPath, registerAuthHook } from "./auth.js";
import { CopilotProxyTokenStore } from "./copilot-proxy/auth.js";
import { CopilotProxyConnectionRegistry } from "./copilot-proxy/registry.js";
import { registerCopilotProxyWebsocket } from "./copilot-proxy/server.js";
import { registerCorsHook } from "./cors.js";
import { createIpRateLimiter } from "./rate-limit.js";
import { responsesRoutes } from "./routes/responses.js";
import { adminRoutes } from "./routes/admin.js";
import { adminWorkspacesRoutes } from "./routes/admin-workspaces.js";
import { InMemoryWorkspaceStorage } from "./workspace/storage.js";
import { registerWorkspaceContext } from "./workspace/context.js";
import { registerWorkspaceAuth } from "./workspace/auth.js";
import { registerUsageTracking } from "./workspace/usage.js";
import type { ChatCompletionsTransport } from "./upstream/chat-completions-client.js";
import { aiChatRoutes } from "./routes/ai-chat.js";
import { copilotImportRoutes } from "./copilot-import/routes.js";

export interface CreateAppOptions {
  config: AppConfig;
  client?: ChatCompletionsTransport;
  fetchFn?: typeof fetch;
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
function registerRateLimitHook(app: FastifyInstance, config: AppConfig): void {
  const rpm = config.rateLimitRpm ?? 0;
  if (rpm <= 0) {
    return;
  }

  if (!config.gatewayAuthToken) {
    app.log.warn(
      "rate_limit_rpm is configured but gateway_auth_token_env is not set; the per-IP rate limiter is inactive because auth is disabled.",
    );
    return;
  }

  const limiter = createIpRateLimiter({ windowMs: 60_000, maxRequests: rpm });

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
    if (isAuthSkippedPath(request.url)) {
      return;
    }

    const result = limiter.check(request.ip, Date.now());
    if (result.limited) {
      const retryAfter = result.retryAfterSeconds ?? 1;
      const path = request.url.split("?")[0] ?? "";
      const isAnthropic = path === "/v1/messages" || path === "/v1/messages/count_tokens";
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
 *  - no gateway token configured → 401 (authenticate; none configured);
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

    const path = request.url.split("?")[0] ?? "";
    // Match every method under /admin/* (parameterized routes included:
    // /admin/models/:name, /admin/chains/:name).
    if (path !== "/admin" && !path.startsWith("/admin/")) {
      return;
    }

    if (!config.gatewayAuthToken) {
      // Fail-closed: authenticate, none configured.
      return reply.code(401).send({
        error: {
          message: "Admin authentication is required. Configure a gateway auth token.",
          type: "authentication_error",
        },
      });
    }

    const providedToken = extractAuthToken(request);
    if (!providedToken || !constantTimeEquals(providedToken, config.gatewayAuthToken)) {
      return reply.code(403).send({
        error: {
          message: "Forbidden: admin access requires a valid gateway auth token.",
          type: "authentication_error",
        },
      });
    }
  });
}

export function createApp(options: CreateAppOptions) {
  const maxBodySizeKb = Number.isFinite(options.config.maxBodySizeKb) && options.config.maxBodySizeKb > 0
    ? options.config.maxBodySizeKb
    : 1024;
  const config: AppConfig = {
    ...options.config,
    maxBodySizeKb,
    healthProbeEnabled: options.config.healthProbeEnabled ?? false,
    workspace: options.config.workspace ?? { enabled: false },
    modelChains: options.config.modelChains ?? [],
  };
  const copilotProxyConfig = getCopilotProxyConfig(config);
  const copilotProxyTokenStore = new CopilotProxyTokenStore({
    tokenTtlSeconds: copilotProxyConfig.tokenTtlSeconds,
    maxTokens: copilotProxyConfig.maxTokens,
  });
  const copilotProxyRegistry = new CopilotProxyConnectionRegistry({ allowedPrefixes: copilotProxyConfig.allowedPrefixes });
  const workspaceStorage = new InMemoryWorkspaceStorage();
  const app = Fastify({
    bodyLimit: config.maxBodySizeKb * 1024,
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

  if (config.corsOrigin) {
    registerCorsHook(app, config.corsOrigin);
  }

  // Admin guard runs before the rate-limit and data-endpoint auth hooks so that
  // /admin/* is fail-closed (401/403) regardless of the default-open data
  // posture. A rejected admin request short-circuits the lifecycle; an allowed
  // one continues to the standard hooks.
  registerAdminGuard(app, config);

  registerRateLimitHook(app, config);

  if (config.workspace.enabled) {
    registerWorkspaceContext(app, {
      storage: workspaceStorage,
      enabled: true,
    });
    registerWorkspaceAuth(app, {
      storage: workspaceStorage,
      enabled: true,
      gatewayAuthToken: config.gatewayAuthToken,
    });
    registerUsageTracking(app, {
      storage: workspaceStorage,
      enabled: true,
    });
  } else if (config.gatewayAuthToken) {
    // When workspace is disabled, use the simpler gateway auth hook
    registerAuthHook(app, config.gatewayAuthToken);
  }

  app.get("/healthz", async (_request, reply) => {
    app.log.debug("Serving health check response.");

    const healthResponse: { ok: boolean; models: number; configured: boolean; upstream?: string } = {
      ok: true,
      models: config.models.length,
      configured: config.models.length > 0,
    };

    if (config.healthProbeEnabled && config.models.length > 0) {
      try {
        const probeUrl = `${config.upstreamBaseUrl}/models`;
        const fetchToUse = options.fetchFn ?? fetch;
        const probeResponse = await fetchToUse(probeUrl, {
          signal: AbortSignal.timeout(5000),
        });

        if (probeResponse.ok) {
          healthResponse.upstream = "reachable";
        } else {
          healthResponse.upstream = "unreachable";
          return reply.code(503).send({
            ok: false,
            error: "Upstream unreachable.",
            upstream: "unreachable",
          });
        }
      } catch {
        return reply.code(503).send({
          ok: false,
          error: "Upstream unreachable.",
          upstream: "unreachable",
        });
      }
    }

    return healthResponse;
  });

  app.post("/api/proxy-token", async (_request, reply) => {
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

  app.get("/api/channels", async (_request, reply) => {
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

    return copilotProxyRegistry.getChannelsInfo();
  });

  if (copilotProxyConfig.enabled) {
    void app.register(websocket);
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

  const routeOptions: {
    config: AppConfig;
    client?: ChatCompletionsTransport;
    fetchFn?: typeof fetch;
    copilotProxyRegistry?: CopilotProxyConnectionRegistry;
    allowedPrefixes?: readonly string[];
  } = {
    config,
    copilotProxyRegistry,
    allowedPrefixes: copilotProxyConfig.allowedPrefixes,
  };

  if (options.client) {
    routeOptions.client = options.client;
  }

  if (options.fetchFn) {
    routeOptions.fetchFn = options.fetchFn;
  }

  void app.register(responsesRoutes, routeOptions);
  const aiChatRouteOptions: { config: AppConfig; client?: ChatCompletionsTransport; fetchFn?: typeof fetch } = {
    config,
    ...(options.client ? { client: options.client } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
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
