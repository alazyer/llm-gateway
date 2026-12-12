/**
 * Workspace usage tracking.
 * Provides a Fastify hook to record per-workspace request metrics
 * and a helper to compute estimated costs.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";

import type { WorkspaceStorage } from "./storage.js";

export interface RegisterUsageTrackingOptions {
  storage: WorkspaceStorage;
  enabled: boolean;
}

/**
 * Model pricing per 1K tokens (simplified, USD).
 * Only used for estimation; users should verify against actual provider invoices.
 */
const MODEL_PRICING: Record<string, { inputPer1k: number; outputPer1k: number }> = {
  "glm-5.1": { inputPer1k: 0.001, outputPer1k: 0.002 },
  "claude-sonnet-4-5": { inputPer1k: 0.003, outputPer1k: 0.015 },
  "claude-opus-5": { inputPer1k: 0.015, outputPer1k: 0.075 },
  "coder-alias": { inputPer1k: 0.001, outputPer1k: 0.002 },
};

export function estimateCostUsd(model: string, promptTokens: number, completionTokens: number): number {
  const pricing = Object.hasOwn(MODEL_PRICING, model) ? MODEL_PRICING[model] : undefined;
  if (!pricing) {
    // Default: minimal estimate for unknown models
    return (promptTokens + completionTokens) * 0.000_001;
  }
  return (promptTokens / 1_000) * pricing.inputPer1k + (completionTokens / 1_000) * pricing.outputPer1k;
}

/**
 * Register an onResponse hook to record usage metrics per workspace.
 * Only records when workspace context is present (i.e., request included
 * X-Workspace-Id header or was authenticated with a workspace token).
 */
export function registerUsageTracking(
  app: FastifyInstance,
  options: RegisterUsageTrackingOptions,
): void {
  app.addHook("onResponse", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!options.enabled) {
      return;
    }

    const workspace = request.workspace;
    if (!workspace) {
      return;
    }

    // Only record for successful proxy requests to model endpoints
    const statusCode = reply.statusCode;
    if (statusCode < 200 || statusCode >= 300) {
      return;
    }

    const path = request.url.split("?")[0] ?? "";
    if (!isModelRoute(path)) {
      return;
    }

    // Extract model name from request body (best-effort)
    const body = request.body as Record<string, unknown> | undefined;
    const model = typeof body?.["model"] === "string" ? body["model"] : "unknown";

    // Skip if the route handler already recorded real usage data.
    if (request.usageRecorded) {
      return;
    }

    // Fallback: record a zero-token entry (request-counting only).
    const promptTokens = 0;
    const completionTokens = 0;
    const totalTokens = 0;

    try {
      await options.storage.recordUsage({
        workspaceId: workspace.id,
        model,
        route: path,
        promptTokens,
        completionTokens,
        totalTokens,
        estimatedCostUsd: estimateCostUsd(model, promptTokens, completionTokens),
      });
    } catch (error) {
      request.log.warn({ workspaceId: workspace.id, error }, "Usage recording failed.");
    }
  });
}

function isModelRoute(path: string): boolean {
  return (
    path === "/responses" ||
    path === "/v1/responses" ||
    path === "/v1/chat/completions" ||
    path === "/v1/messages" ||
    path === "/v1/messages/count_tokens"
  );
}

export interface UsageData {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export function extractUsageFromBody(body: Record<string, unknown>): UsageData | undefined {
  const usage = body["usage"] as Record<string, unknown> | undefined;
  if (usage === undefined || usage === null || typeof usage !== "object") {
    return undefined;
  }

  const promptTokens = typeof usage["prompt_tokens"] === "number" ? usage["prompt_tokens"] : 0;
  const completionTokens = typeof usage["completion_tokens"] === "number" ? usage["completion_tokens"] : 0;
  let totalTokens = typeof usage["total_tokens"] === "number" ? usage["total_tokens"] : 0;

  if (totalTokens === 0 && promptTokens > 0 && completionTokens > 0) {
    totalTokens = promptTokens + completionTokens;
  }

  return { promptTokens, completionTokens, totalTokens };
}

/**
 * Record usage from a route handler where the upstream response is available.
 * This is the reliable way to capture usage data.
 */
export async function recordRequestUsage(
  storage: WorkspaceStorage,
  workspaceId: string,
  model: string,
  route: string,
  usage: { promptTokens: number; completionTokens: number; totalTokens: number },
): Promise<void> {
  await storage.recordUsage({
    workspaceId,
    model,
    route,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    estimatedCostUsd: estimateCostUsd(model, usage.promptTokens, usage.completionTokens),
  });
}
