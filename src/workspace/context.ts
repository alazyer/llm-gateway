/**
 * Workspace context middleware.
 * Extracts workspace ID from request headers (X-Workspace-Id),
 * validates the workspace exists and is active, and injects
 * workspace context into the request.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";

import { isAdminPath, isAnthropicMessagesPath, isAuthSkippedPath } from "../auth-utils.js";
import type { Workspace, WorkspaceModelConfig, WorkspaceToken } from "./entity.js";
import type { WorkspaceStorage } from "./storage.js";

declare module "fastify" {
  interface FastifyRequest {
    workspace?: Workspace | undefined;
    workspaceModelConfig?: WorkspaceModelConfig | undefined;
    workspaceToken?: WorkspaceToken | undefined;
    usageRecorded?: boolean;
  }
}

export interface RegisterWorkspaceContextOptions {
  storage: WorkspaceStorage;
  enabled: boolean;
}

const WORKSPACE_HEADER = "x-workspace-id";

export function registerWorkspaceContext(
  app: FastifyInstance,
  options: RegisterWorkspaceContextOptions,
): void {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    // If workspace support is disabled, skip entirely
    if (!options.enabled) {
      return;
    }

    // Skip workspace context for admin and public discovery/health routes
    if (isAdminPath(request.url) || isAuthSkippedPath(request.url, request.method)) {
      return;
    }

    const workspaceId = request.headers[WORKSPACE_HEADER];
    if (Array.isArray(workspaceId)) {
      const error = {
        message: "Multiple X-Workspace-Id headers are not allowed.",
        type: "invalid_request_error",
      };
      return reply.code(400).send(isAnthropicMessagesPath(request.url) ? { type: "error", error } : { error });
    }

    if (typeof workspaceId !== "string" || workspaceId.trim().length === 0) {
      // No workspace header — allow request through without workspace context
      // (falls back to global config or workspace token context)
      return;
    }

    const trimmed = workspaceId.trim();

    if (request.workspace) {
      if (trimmed !== request.workspace.id) {
        const error = {
          message: "X-Workspace-Id header does not match the authenticated workspace token.",
          type: "permission_error",
        };
        return reply.code(403).send(isAnthropicMessagesPath(request.url) ? { type: "error", error } : { error });
      }
      return;
    }

    const workspace = await options.storage.getWorkspace(trimmed);
    if (!workspace) {
      const error = {
        message: `Workspace \`${trimmed}\` not found.`,
        type: "invalid_request_error",
      };
      return reply.code(404).send(isAnthropicMessagesPath(request.url) ? { type: "error", error } : { error });
    }

    if (workspace.status !== "active") {
      const error = {
        message: `Workspace \`${workspace.name}\` is ${workspace.status}.`,
        type: "invalid_request_error",
      };
      return reply.code(403).send(isAnthropicMessagesPath(request.url) ? { type: "error", error } : { error });
    }

    request.workspace = workspace;
    request.workspaceModelConfig = (await options.storage.getModelConfig(trimmed)) ?? undefined;

    // Augment log context with workspace_id
    request.log = request.log.child({ workspace_id: workspace.id });
  });
}
