/**
 * Workspace-scoped authentication.
 * Validates workspace API keys and checks token scopes.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";

import { constantTimeEquals } from "../auth-compare.js";
import { extractAuthToken, sendAuthError, isAdminPath, isAnthropicMessagesPath, isAuthSkippedPath } from "../auth-utils.js";
import type { TokenScope } from "./entity.js";
import type { WorkspaceStorage } from "./storage.js";

export interface RegisterWorkspaceAuthOptions {
  storage: WorkspaceStorage;
  enabled: boolean;
  /** The global gateway auth token, if configured. Workspace tokens bypass this. */
  gatewayAuthToken?: string | undefined;
}

const WORKSPACE_TOKEN_PREFIX = "wks_";

function isWorkspaceToken(token: string): boolean {
  return token.startsWith(WORKSPACE_TOKEN_PREFIX);
}

/**
 * Check if a token scope satisfies a required scope.
 * Admin > write > read.
 */
export function scopeSatisfies(tokenScope: TokenScope, requiredScope: TokenScope): boolean {
  const hierarchy: Record<TokenScope, number> = {
    admin: 3,
    write: 2,
    read: 1,
  };
  return hierarchy[tokenScope] >= hierarchy[requiredScope];
}

export function registerWorkspaceAuth(
  app: FastifyInstance,
  options: RegisterWorkspaceAuthOptions,
): void {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!options.enabled) {
      return;
    }

    // Admin authentication is handled by the app's earlier admin guard.
    if (isAdminPath(request.url) || isAuthSkippedPath(request.url, request.method)) {
      return;
    }

    const providedToken = extractAuthToken(request);
    if (!providedToken) {
      // If gateway auth is configured or the caller attempts to scope to a
      // workspace via X-Workspace-Id without a token, reject with 401.
      if (options.gatewayAuthToken || request.headers["x-workspace-id"] !== undefined) {
        return sendAuthError(reply, request);
      }
      // No auth configured, allow through
      return;
    }

    // If the token is a workspace token, validate it against workspace storage
    if (isWorkspaceToken(providedToken)) {
      const tokenRecord = request.workspaceToken ?? await options.storage.validateToken(providedToken);
      if (!tokenRecord) {
        return sendAuthError(reply, request);
      }

      // Inject workspace context from the token
      const workspace = await options.storage.getWorkspace(tokenRecord.workspaceId);
      if (!workspace || workspace.status !== "active") {
        return sendAuthError(reply, request);
      }

      const requiredScope = request.method === "GET" || request.method === "HEAD" ? "read" : "write";
      if (!tokenRecord.scopes.some((scope) => scopeSatisfies(scope, requiredScope))) {
        const error = {
          type: "permission_error",
          message: `Workspace token requires ${requiredScope} scope.`,
        };
        return reply.code(403).send(isAnthropicMessagesPath(request.url) ? { type: "error", error } : { error });
      }

      request.workspace = workspace;
      request.workspaceModelConfig = (await options.storage.getModelConfig(tokenRecord.workspaceId)) ?? undefined;

      // Store token record for scope checks
      request.workspaceToken = tokenRecord;

      // Augment log context
      request.log = request.log.child({
        workspace_id: workspace.id,
        workspace_token_id: tokenRecord.id,
      });

      return;
    }

    // If not a workspace token, check against gateway auth token
    if (!options.gatewayAuthToken || !constantTimeEquals(providedToken, options.gatewayAuthToken)) {
      return sendAuthError(reply, request);
    }
  });
}
