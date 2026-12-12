/**
 * Unit tests for `extractUsageFromBody` and the `onResponse` usage-tracking
 * dedup behavior.
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import {
  estimateCostUsd,
  extractUsageFromBody,
  recordRequestUsage,
  registerUsageTracking,
  type UsageData,
} from "../src/workspace/usage.js";
import { InMemoryWorkspaceStorage } from "../src/workspace/storage.js";

describe("extractUsageFromBody", () => {
  it("extracts a full usage object", () => {
    const body = { usage: { prompt_tokens: 42, completion_tokens: 58, total_tokens: 100 } };
    expect(extractUsageFromBody(body)).toEqual({
      promptTokens: 42,
      completionTokens: 58,
      totalTokens: 100,
    });
  });

  it("computes total_tokens when missing but prompt + completion are present", () => {
    const body = { usage: { prompt_tokens: 42, completion_tokens: 58 } };
    expect(extractUsageFromBody(body)).toEqual({
      promptTokens: 42,
      completionTokens: 58,
      totalTokens: 100,
    });
  });

  it("returns undefined when no usage object is present", () => {
    const body = { choices: [] };
    expect(extractUsageFromBody(body)).toBeUndefined();
  });

  it("returns undefined when usage is null", () => {
    const body = { usage: null };
    expect(extractUsageFromBody(body)).toBeUndefined();
  });

  it("returns zero values when usage object is empty", () => {
    const body = { usage: {} };
    expect(extractUsageFromBody(body)).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    });
  });

  it("returns zero values for non-number fields", () => {
    const body = { usage: { prompt_tokens: "abc" } };
    expect(extractUsageFromBody(body)).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    });
  });
});

describe("registerUsageTracking dedup", () => {
  it("skips recording when request.usageRecorded is true", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const workspace = await storage.createWorkspace({
      name: "test",
      displayName: "Test",
      ownerId: "owner",
    });

    const recordUsageSpy = vi.spyOn(storage, "recordUsage");

    const app = Fastify({ logger: false });
    registerUsageTracking(app, { storage, enabled: true });

    app.get("/v1/chat/completions", async (request, reply) => {
      request.workspace = workspace;
      request.usageRecorded = true;
      return reply.code(200).send({ ok: true });
    });

    try {
      await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "test-model", messages: [{ role: "user", content: "hi" }] },
      });

      // The onResponse hook should skip because usageRecorded is true.
      expect(recordUsageSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("records a zero-token entry when usageRecorded is not set", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const workspace = await storage.createWorkspace({
      name: "test",
      displayName: "Test",
      ownerId: "owner",
    });

    const app = Fastify({ logger: false });
    registerUsageTracking(app, { storage, enabled: true });

    app.post("/v1/chat/completions", async (request, reply) => {
      request.workspace = workspace;
      return reply.code(200).send({ ok: true });
    });

    try {
      await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "test-model", messages: [{ role: "user", content: "hi" }] },
      });

      const summary = await storage.getUsageSummary(
        workspace.id,
        "2000-01-01T00:00:00.000Z",
        "2999-12-31T23:59:59.999Z",
      );
      expect(summary.totalRequests).toBe(1);
      expect(summary.totalPromptTokens).toBe(0);
      expect(summary.totalCompletionTokens).toBe(0);
    } finally {
      await app.close();
    }
  });
});

describe("recordRequestUsage", () => {
  it("records usage via the storage interface", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const workspace = await storage.createWorkspace({
      name: "test",
      displayName: "Test",
      ownerId: "owner",
    });

    const usage: UsageData = { promptTokens: 100, completionTokens: 200, totalTokens: 300 };
    await recordRequestUsage(storage, workspace.id, "test-model", "/v1/chat/completions", usage);

    const summary = await storage.getUsageSummary(
      workspace.id,
      "2000-01-01T00:00:00.000Z",
      "2999-12-31T23:59:59.999Z",
    );
    expect(summary.totalRequests).toBe(1);
    expect(summary.totalPromptTokens).toBe(100);
    expect(summary.totalCompletionTokens).toBe(200);
    expect(summary.totalTokens).toBe(300);
  });

  it("handles Object.prototype model names in estimateCostUsd without NaN", () => {
    const cost = estimateCostUsd("toString", 500, 500);
    expect(Number.isFinite(cost)).toBe(true);
    expect(cost).toBeCloseTo(0.001, 6);
  });

  it("catches async storage.recordUsage rejections in registerUsageTracking onResponse hook", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const workspace = await storage.createWorkspace({
      name: "test",
      displayName: "Test",
      ownerId: "owner",
    });
    vi.spyOn(storage, "recordUsage").mockRejectedValueOnce(new Error("DB write failure"));

    const app = Fastify({ logger: false });
    registerUsageTracking(app, { storage, enabled: true });

    app.post("/v1/chat/completions", async (request, reply) => {
      request.workspace = workspace;
      return reply.code(200).send({ ok: true });
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "test-model", messages: [{ role: "user", content: "hi" }] },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
