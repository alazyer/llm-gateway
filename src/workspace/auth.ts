/**
 * Workspace-scoped authentication.
 * Validates workspace API keys and checks token scopes.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";

import { constantTimeEquals } from "../auth-compare.js";
import { extractAuthToken, sendAuthError, isAuthSkippedPath } from "../auth-utils.js";
import type { WorkspaceToken, TokenScope } from "./entity.js";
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

    // Skip auth for health and OPTIONS
    if (isAuthSkippedPath(request.url, request.method)) {
      return;
    }

    const providedToken = extractAuthToken(request);
    if (!providedToken) {
      // If gateway auth is configured and no token provided, reject
      if (options.gatewayAuthToken) {
        return sendAuthError(reply, request);
      }
      // No auth configured, allow through
      return;
    }

    // If the token is a workspace token, validate it against workspace storage
    if (isWorkspaceToken(providedToken)) {
      const tokenRecord = await options.storage.validateToken(providedToken);
      if (!tokenRecord) {
        return sendAuthError(reply, request);
      }

      // Inject workspace context from the token
      const workspace = await options.storage.getWorkspace(tokenRecord.workspaceId);
      if (!workspace || workspace.status !== "active") {
        return sendAuthError(reply, request);
      }

      request.workspace = workspace;
      request.workspaceModelConfig = (await options.storage.getModelConfig(tokenRecord.workspaceId)) ?? undefined;

      // Store token record for scope checks
      (request as unknown as { workspaceToken: WorkspaceToken }).workspaceToken = tokenRecord;

      // Augment log context
      request.log = request.log.child({
        workspace_id: workspace.id,
        workspace_token_id: tokenRecord.id,
      });

      return;
    }

    // If not a workspace token, check against gateway auth token
    if (options.gatewayAuthToken) {
      if (!constantTimeEquals(providedToken, options.gatewayAuthToken)) {
        return sendAuthError(reply, request);
      }
    }
  });
}
