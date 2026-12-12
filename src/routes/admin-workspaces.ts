/**
 * Workspace management admin API routes.
 * All routes require the gateway auth token (not workspace tokens).
 */

import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";

import type { WorkspaceStorage } from "../workspace/storage.js";
import { formatZodError } from "./zod-error.js";

interface AdminWorkspacesRoutesOptions {
  storage: WorkspaceStorage;
  enabled: boolean;
}

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  ownerId: z.string().trim().min(1),
  tags: z.record(z.string(), z.string()).optional(),
});

const updateWorkspaceSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    displayName: z.string().trim().min(1).optional(),
    status: z.enum(["active", "suspended", "deleted"]).optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.displayName !== undefined ||
      data.status !== undefined ||
      data.tags !== undefined,
    { message: "At least one field must be provided" },
  );

const modelConfigSchema = z.object({
  allowedModels: z.array(z.string().trim().min(1)),
  aliases: z.record(z.string().trim().min(1), z.string().trim().min(1)),
});

const createTokenSchema = z.object({
  name: z.string().trim().min(1),
  scopes: z.array(z.enum(["read", "write", "admin"])).min(1),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
});

const createMemberSchema = z.object({
  userId: z.string().trim().min(1),
  role: z.enum(["owner", "admin", "member", "viewer"]),
});

const updateMemberSchema = z.object({
  role: z.enum(["owner", "admin", "member", "viewer"]),
});

const positiveIntQuery = z
  .string()
  .trim()
  .regex(/^[1-9]\d*$/, "Must be a positive integer")
  .transform((value) => Number.parseInt(value, 10));

const nonNegativeIntQuery = z
  .string()
  .trim()
  .regex(/^\d+$/, "Must be a non-negative integer")
  .transform((value) => Number.parseInt(value, 10));

const paginationQuerySchema = z.object({
  limit: positiveIntQuery.optional(),
  offset: nonNegativeIntQuery.optional(),
});

const listWorkspacesQuerySchema = paginationQuerySchema.extend({
  status: z.enum(["active", "suspended", "deleted"]).optional(),
});

const isoDateQuery = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: "Must be a valid ISO date or timestamp",
  });

const usagePeriodQuerySchema = z
  .object({
    periodStart: isoDateQuery.optional(),
    periodEnd: isoDateQuery.optional(),
  })
  .refine(
    (data) => !data.periodStart || !data.periodEnd || data.periodStart <= data.periodEnd,
    { message: "periodStart must be less than or equal to periodEnd" },
  );

export const adminWorkspacesRoutes: FastifyPluginAsync<AdminWorkspacesRoutesOptions> = async (app, options) => {
  if (!options.enabled) {
    return;
  }

  const storage = options.storage;

  // ── Workspace CRUD ──────────────────────────────────────────

  app.post("/admin/workspaces", async (request: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => {
    const parsed = createWorkspaceSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: formatZodError(parsed.error),
      });
    }

    const workspace = await storage.createWorkspace(parsed.data);
    return reply.code(201).send(workspace);
  });

  app.get("/admin/workspaces", async (request: FastifyRequest<{ Querystring: { status?: string; limit?: string; offset?: string } }>, reply: FastifyReply) => {
    const parsedQuery = listWorkspacesQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        error: formatZodError(parsedQuery.error),
      });
    }

    const workspaces = await storage.listWorkspaces(parsedQuery.data);
    return reply.send({ data: workspaces });
  });

  app.get("/admin/workspaces/:id", async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }
    return reply.send(workspace);
  });

  app.put("/admin/workspaces/:id", async (request: FastifyRequest<{ Params: { id: string }; Body: unknown }>, reply: FastifyReply) => {
    const parsed = updateWorkspaceSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: formatZodError(parsed.error),
      });
    }

    const updated = await storage.updateWorkspace(request.params.id, parsed.data);
    if (!updated) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }
    return reply.send(updated);
  });

  app.delete("/admin/workspaces/:id", async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const deleted = await storage.deleteWorkspace(request.params.id);
    if (!deleted) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }
    return reply.code(204).send();
  });

  // ── Model Configuration ────────────────────────────────────

  app.get("/admin/workspaces/:id/models", async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }
    const config = await storage.getModelConfig(request.params.id);
    return reply.send(config ?? { allowedModels: [], aliases: {} });
  });

  app.put("/admin/workspaces/:id/models", async (request: FastifyRequest<{ Params: { id: string }; Body: unknown }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }

    const parsed = modelConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: formatZodError(parsed.error),
      });
    }

    const config = await storage.setModelConfig(request.params.id, parsed.data);
    return reply.send(config);
  });

  app.get("/admin/workspaces/:id/aliases", async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }
    const config = await storage.getModelConfig(request.params.id);
    return reply.send(config?.aliases ?? {});
  });

  app.put("/admin/workspaces/:id/aliases", async (request: FastifyRequest<{ Params: { id: string }; Body: unknown }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }

    const aliasesSchema = z.record(z.string().trim().min(1), z.string().trim().min(1));
    const parsed = aliasesSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: formatZodError(parsed.error),
      });
    }

    const existing = await storage.getModelConfig(request.params.id) ?? { allowedModels: [], aliases: {} };
    const config = await storage.setModelConfig(request.params.id, {
      ...existing,
      aliases: parsed.data,
    });
    return reply.send(config.aliases);
  });

  // ── Auth Management ────────────────────────────────────────

  app.post("/admin/workspaces/:id/tokens", async (request: FastifyRequest<{ Params: { id: string }; Body: unknown }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }
    if (workspace.status !== "active") {
      return reply.code(400).send({
        error: `Cannot create credentials for ${workspace.status} workspace \`${request.params.id}\`.`,
      });
    }

    const parsed = createTokenSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: formatZodError(parsed.error),
      });
    }

    const result = await storage.createToken({
      workspaceId: request.params.id,
      name: parsed.data.name,
      scopes: parsed.data.scopes,
      expiresAt: parsed.data.expiresAt ?? null,
    });

    return reply.code(201).send({
      id: result.record.id,
      token: result.token,
      name: result.record.name,
      scopes: result.record.scopes,
      expires_at: result.record.expiresAt,
      created_at: result.record.createdAt,
    });
  });

  app.get("/admin/workspaces/:id/tokens", async (request: FastifyRequest<{ Params: { id: string }; Querystring: { limit?: string; offset?: string } }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }

    const parsedQuery = paginationQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        error: formatZodError(parsedQuery.error),
      });
    }

    const tokens = await storage.listTokens(request.params.id, parsedQuery.data);
    // Strip hashes from the response
    const safe = tokens.map((t) => ({
      id: t.id,
      name: t.name,
      scopes: t.scopes,
      expires_at: t.expiresAt,
      created_at: t.createdAt,
      last_used_at: t.lastUsedAt,
    }));
    return reply.send({ data: safe });
  });

  app.delete("/admin/workspaces/:id/tokens/:tokenId", async (request: FastifyRequest<{ Params: { id: string; tokenId: string } }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }

    const revoked = await storage.revokeToken(request.params.id, request.params.tokenId);
    if (!revoked) {
      return reply.code(404).send({
        error: `Token \`${request.params.tokenId}\` not found in this workspace.`,
      });
    }
    return reply.code(204).send();
  });

  // ── RBAC ───────────────────────────────────────────────────

  app.post("/admin/workspaces/:id/members", async (request: FastifyRequest<{ Params: { id: string }; Body: unknown }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }

    const parsed = createMemberSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: formatZodError(parsed.error),
      });
    }
    if (parsed.data.userId === workspace.ownerId && parsed.data.role !== "owner") {
      return reply.code(400).send({
        error: `Cannot change role of workspace owner \`${workspace.ownerId}\`.`,
      });
    }

    const member = await storage.addMember({
      workspaceId: request.params.id,
      userId: parsed.data.userId,
      role: parsed.data.role,
    });
    return reply.code(201).send(member);
  });

  app.get("/admin/workspaces/:id/members", async (request: FastifyRequest<{ Params: { id: string }; Querystring: { limit?: string; offset?: string } }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }

    const parsedQuery = paginationQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        error: formatZodError(parsedQuery.error),
      });
    }

    const members = await storage.listMembers(request.params.id, parsedQuery.data);
    return reply.send({ data: members });
  });

  app.put("/admin/workspaces/:id/members/:userId", async (request: FastifyRequest<{ Params: { id: string; userId: string }; Body: unknown }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }

    const parsed = updateMemberSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: formatZodError(parsed.error),
      });
    }
    if (request.params.userId === workspace.ownerId && parsed.data.role !== "owner") {
      return reply.code(400).send({
        error: `Cannot change role of workspace owner \`${workspace.ownerId}\`.`,
      });
    }

    const updated = await storage.updateMemberRole(request.params.id, request.params.userId, parsed.data.role);
    if (!updated) {
      return reply.code(404).send({
        error: `Member \`${request.params.userId}\` not found in this workspace.`,
      });
    }
    return reply.send(updated);
  });

  app.delete("/admin/workspaces/:id/members/:userId", async (request: FastifyRequest<{ Params: { id: string; userId: string } }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }
    if (request.params.userId === workspace.ownerId) {
      return reply.code(400).send({
        error: `Cannot remove workspace owner \`${workspace.ownerId}\`.`,
      });
    }

    const removed = await storage.removeMember(request.params.id, request.params.userId);
    if (!removed) {
      return reply.code(404).send({
        error: `Member \`${request.params.userId}\` not found in this workspace.`,
      });
    }
    return reply.code(204).send();
  });

  // ── Usage Reporting ────────────────────────────────────────

  app.get("/admin/workspaces/:id/usage", async (request: FastifyRequest<{ Params: { id: string }; Querystring: { periodStart?: string; periodEnd?: string } }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }

    const parsedQuery = usagePeriodQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        error: formatZodError(parsedQuery.error),
      });
    }

    const { periodStart, periodEnd } = resolvePeriod(parsedQuery.data.periodStart, parsedQuery.data.periodEnd);
    const summary = await storage.getUsageSummary(request.params.id, periodStart, periodEnd);
    return reply.send(summary);
  });

  app.get("/admin/workspaces/:id/usage/daily", async (request: FastifyRequest<{ Params: { id: string }; Querystring: { periodStart?: string; periodEnd?: string } }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }

    const parsedQuery = usagePeriodQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        error: formatZodError(parsedQuery.error),
      });
    }

    const { periodStart, periodEnd } = resolvePeriod(parsedQuery.data.periodStart, parsedQuery.data.periodEnd);
    const daily = await storage.getDailyUsage(request.params.id, periodStart, periodEnd);
    return reply.send({ data: daily });
  });

  app.get("/admin/workspaces/:id/usage/models", async (request: FastifyRequest<{ Params: { id: string }; Querystring: { periodStart?: string; periodEnd?: string } }>, reply: FastifyReply) => {
    const workspace = await storage.getWorkspace(request.params.id);
    if (!workspace) {
      return reply.code(404).send({
        error: `Workspace \`${request.params.id}\` not found.`,
      });
    }

    const parsedQuery = usagePeriodQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        error: formatZodError(parsedQuery.error),
      });
    }

    const { periodStart, periodEnd } = resolvePeriod(parsedQuery.data.periodStart, parsedQuery.data.periodEnd);
    const byModel = await storage.getUsageByModel(request.params.id, periodStart, periodEnd);
    return reply.send({ data: byModel });
  });
};

function resolvePeriod(periodStart?: string, periodEnd?: string): { periodStart: string; periodEnd: string } {
  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000);
  return {
    periodStart: periodStart ?? thirtyDaysAgo.toISOString(),
    periodEnd: periodEnd ?? now.toISOString(),
  };
}
