import { describe, expect, it, vi, beforeEach } from "vitest";

import { InMemoryWorkspaceStorage } from "../src/workspace/storage.js";
import { roleHasPermission, scopeToRole, scopeHasPermission, userHasPermission } from "../src/workspace/rbac.js";
import { estimateCostUsd } from "../src/workspace/usage.js";
import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";

const baseConfig: AppConfig = {
  host: "127.0.0.1",
  port: 3001,
  logLevel: "silent",
  upstreamBaseUrl: "https://provider.example/v1",
  defaultModel: "glm-5.1",
  requestTimeoutMs: 30000,
  maxRetries: 0,
  maxBodySizeKb: 1024,
  healthProbeEnabled: false,
  workspace: { enabled: false },
  models: [
    {
      name: "glm-5.1",
      upstreamModel: "glm-5.1",
      baseUrl: "https://provider.example/v1",
      apiKey: "secret-key",
      ownedBy: "zhipu",
      created: 1_718_000_000,
      supportsTools: true,
supportsStreaming: true,
inputModalities: ["text"],
outputModalities: ["text"],
      unknownFieldMode: "warn",
      unknownFieldWindowRequests: 100,
    },
  ],
};

describe("Workspace Storage", () => {
  let storage: InMemoryWorkspaceStorage;

  beforeEach(() => {
    storage = new InMemoryWorkspaceStorage();
  });

  describe("Workspace CRUD", () => {
    it("creates a workspace", async () => {
      const ws = await storage.createWorkspace({
        name: "test-workspace",
        displayName: "Test Workspace",
        ownerId: "user-1",
      });

      expect(ws.id).toBeDefined();
      expect(ws.name).toBe("test-workspace");
      expect(ws.displayName).toBe("Test Workspace");
      expect(ws.ownerId).toBe("user-1");
      expect(ws.status).toBe("active");
    });

    it("lists workspaces", async () => {
      await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      await storage.createWorkspace({ name: "ws2", displayName: "WS2", ownerId: "u2" });

      const list = await storage.listWorkspaces();
      expect(list).toHaveLength(2);
    });

    it("updates a workspace", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      const updated = await storage.updateWorkspace(ws.id, { displayName: "Updated" });

      expect(updated?.displayName).toBe("Updated");
    });

    it("soft deletes a workspace", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      const deleted = await storage.deleteWorkspace(ws.id);

      expect(deleted).toBe(true);
      const found = await storage.getWorkspace(ws.id);
      expect(found?.status).toBe("deleted");
    });
  });

  describe("Model Configuration", () => {
    it("sets and gets model config", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      const config = await storage.setModelConfig(ws.id, {
        allowedModels: ["glm-5.1"],
        aliases: { "my-model": "glm-5.1" },
      });

      expect(config.allowedModels).toEqual(["glm-5.1"]);
      expect(config.aliases["my-model"]).toBe("glm-5.1");

      const retrieved = await storage.getModelConfig(ws.id);
      expect(retrieved?.allowedModels).toEqual(["glm-5.1"]);
    });
  });

  describe("Auth Tokens", () => {
    it("creates and validates a token", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      const { token, record } = await storage.createToken({
        workspaceId: ws.id,
        name: "test-token",
        scopes: ["read", "write"],
      });

      expect(token.startsWith("wks_")).toBe(true);
      expect(record.name).toBe("test-token");
      expect(record.scopes).toEqual(["read", "write"]);

      const validated = await storage.validateToken(token);
      expect(validated).toBeDefined();
      expect(validated?.id).toBe(record.id);
    });

    it("rejects invalid token", async () => {
      const validated = await storage.validateToken("wks_invalid");
      expect(validated).toBeUndefined();
    });

    it("revokes a token", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      const { token, record } = await storage.createToken({
        workspaceId: ws.id,
        name: "test-token",
        scopes: ["read"],
      });

      const revoked = await storage.revokeToken(ws.id, record.id);
      expect(revoked).toBe(true);

      const validated = await storage.validateToken(token);
      expect(validated).toBeUndefined();
    });

    it("lists tokens", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      await storage.createToken({ workspaceId: ws.id, name: "t1", scopes: ["read"] });
      await storage.createToken({ workspaceId: ws.id, name: "t2", scopes: ["write"] });

      const tokens = await storage.listTokens(ws.id);
      expect(tokens).toHaveLength(2);
    });
  });

  describe("RBAC", () => {
    it("adds and lists members", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });

      const members = await storage.listMembers(ws.id);
      expect(members).toHaveLength(2); // owner + added member
    });

    it("updates member role", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });

      const updated = await storage.updateMemberRole(ws.id, "u2", "admin");
      expect(updated?.role).toBe("admin");
    });

    it("removes a member", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });

      const removed = await storage.removeMember(ws.id, "u2");
      expect(removed).toBe(true);

      const members = await storage.listMembers(ws.id);
      expect(members).toHaveLength(1);
    });

    it("gets member role", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      const role = await storage.getMemberRole(ws.id, "u1");
      expect(role).toBe("owner");
    });
  });

  describe("Usage Tracking", () => {
    it("records and summarizes usage", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      await storage.recordUsage({
        workspaceId: ws.id,
        model: "glm-5.1",
        route: "/v1/responses",
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        estimatedCostUsd: 0.001,
      });

      const summary = await storage.getUsageSummary(ws.id, "2000-01-01T00:00:00Z", "2099-12-31T23:59:59Z");
      expect(summary.totalRequests).toBe(1);
      expect(summary.totalPromptTokens).toBe(100);
      expect(summary.totalCompletionTokens).toBe(50);
    });

    it("groups usage by model", async () => {
      const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
      await storage.recordUsage({
        workspaceId: ws.id,
        model: "glm-5.1",
        route: "/v1/responses",
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        estimatedCostUsd: 0.001,
      });
      await storage.recordUsage({
        workspaceId: ws.id,
        model: "claude-sonnet-4-5",
        route: "/v1/responses",
        promptTokens: 200,
        completionTokens: 100,
        totalTokens: 300,
        estimatedCostUsd: 0.002,
      });

      const byModel = await storage.getUsageByModel(ws.id, "2000-01-01T00:00:00Z", "2099-12-31T23:59:59Z");
      expect(byModel).toHaveLength(2);
    });
  });
});

describe("RBAC Permissions", () => {
  it("owner has all permissions", () => {
    expect(roleHasPermission("owner", "workspace:admin")).toBe(true);
    expect(roleHasPermission("owner", "workspace:delete")).toBe(true);
    expect(roleHasPermission("owner", "tokens:write")).toBe(true);
  });

  it("admin cannot delete workspace", () => {
    expect(roleHasPermission("admin", "workspace:delete")).toBe(false);
    expect(roleHasPermission("admin", "workspace:admin")).toBe(false);
  });

  it("member cannot manage tokens", () => {
    expect(roleHasPermission("member", "tokens:write")).toBe(false);
    expect(roleHasPermission("member", "members:write")).toBe(false);
  });

  it("viewer is read-only", () => {
    expect(roleHasPermission("viewer", "requests:read")).toBe(true);
    expect(roleHasPermission("viewer", "requests:write")).toBe(false);
    expect(roleHasPermission("viewer", "tokens:read")).toBe(false);
  });

  it("scope maps to role correctly", () => {
    expect(scopeToRole("admin")).toBe("admin");
    expect(scopeToRole("write")).toBe("member");
    expect(scopeToRole("read")).toBe("viewer");
  });

  it("scope permission checks", () => {
    expect(scopeHasPermission("admin", "tokens:write")).toBe(true);
    expect(scopeHasPermission("write", "tokens:write")).toBe(false);
    expect(scopeHasPermission("read", "requests:read")).toBe(true);
  });
});

describe("Usage Cost Estimation", () => {
  it("estimates cost for known models", () => {
    const cost = estimateCostUsd("glm-5.1", 1000, 500);
    expect(cost).toBeGreaterThan(0);
  });

  it("estimates minimal cost for unknown models", () => {
    const cost = estimateCostUsd("unknown-model", 1000, 500);
    expect(cost).toBeGreaterThan(0);
    expect(cost).toBeLessThan(0.01);
  });
});

describe("Workspace Admin API", () => {
  const workspaceConfig: AppConfig = {
    ...baseConfig,
    workspace: { enabled: true },
    gatewayAuthToken: "admin-token",
  };

  it("creates a workspace via admin API", async () => {
    const app = createApp({ config: workspaceConfig });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/admin/workspaces",
        headers: { "x-api-key": "admin-token" },
        payload: {
          name: "test-ws",
          displayName: "Test Workspace",
          ownerId: "user-1",
        },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.name).toBe("test-ws");
    } finally {
      await app.close();
    }
  });

  it("lists workspaces via admin API", async () => {
    const app = createApp({ config: workspaceConfig });

    try {
      // Create a workspace first
      await app.inject({
        method: "POST",
        url: "/admin/workspaces",
        headers: { "x-api-key": "admin-token" },
        payload: {
          name: "test-ws",
          displayName: "Test Workspace",
          ownerId: "user-1",
        },
      });

      const response = await app.inject({
        method: "GET",
        url: "/admin/workspaces",
        headers: { "x-api-key": "admin-token" },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("creates a token via admin API", async () => {
    const app = createApp({ config: workspaceConfig });

    try {
      // Create workspace
      const createResponse = await app.inject({
        method: "POST",
        url: "/admin/workspaces",
        headers: { "x-api-key": "admin-token" },
        payload: {
          name: "test-ws",
          displayName: "Test Workspace",
          ownerId: "user-1",
        },
      });
      const ws = createResponse.json();

      // Create token
      const tokenResponse = await app.inject({
        method: "POST",
        url: `/admin/workspaces/${ws.id}/tokens`,
        headers: { "x-api-key": "admin-token" },
        payload: {
          name: "test-token",
          scopes: ["read", "write"],
        },
      });

      expect(tokenResponse.statusCode).toBe(201);
      const body = tokenResponse.json();
      expect(body.token.startsWith("wks_")).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("rejects admin API without auth", async () => {
    const app = createApp({ config: workspaceConfig });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/admin/workspaces",
      });

      // Token configured + missing caller token → 403 (fail-closed admin guard
      // now covers /admin/* including /admin/workspaces).
      expect(response.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});

describe("Workspace Token Auth", () => {
  const workspaceConfig: AppConfig = {
    ...baseConfig,
    workspace: { enabled: true },
    gatewayAuthToken: "admin-token",
  };

  it("enforces token scopes on reads, mutations, and model endpoints", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: "completion", object: "chat.completion", created: 1, model: "glm-5.1",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const app = createApp({ config: workspaceConfig, fetchFn: fetchMock as typeof fetch });
    app.get("/scope-test", async () => ({ ok: true }));
    app.patch("/scope-test", async () => ({ ok: true }));
    app.delete("/scope-test", async () => ({ ok: true }));

    try {
      const adminHeaders = { "x-api-key": "admin-token" };
      const created = await app.inject({
        method: "POST", url: "/admin/workspaces", headers: adminHeaders,
        payload: { name: "ws", displayName: "Workspace", ownerId: "owner" },
      });
      expect(created.statusCode).toBe(201);
      const workspaceId = created.json().id as string;
      async function issueToken(scopes: string[]) {
        const response = await app.inject({
          method: "POST", url: `/admin/workspaces/${workspaceId}/tokens`,
          headers: adminHeaders, payload: { name: scopes.join("-"), scopes },
        });
        expect(response.statusCode).toBe(201);
        return response.json().token as string;
      }
      const readToken = await issueToken(["read"]);
      const writeToken = await issueToken(["write"]);
      const adminToken = await issueToken(["admin"]);
      const mixedToken = await issueToken(["read", "write"]);

      for (const token of [readToken, writeToken, adminToken, mixedToken]) {
        const headers = { authorization: `Bearer ${token}` };
        expect((await app.inject({ method: "GET", url: "/scope-test", headers })).statusCode).toBe(200);
        expect((await app.inject({ method: "HEAD", url: "/scope-test", headers })).statusCode).toBe(200);
        const expectedStatus = token === readToken ? 403 : 200;
        for (const method of ["PATCH", "DELETE"] as const) {
          expect((await app.inject({ method, url: "/scope-test", headers })).statusCode).toBe(expectedStatus);
        }
      }

      for (const url of ["/responses", "/v1/responses", "/v1/chat/completions", "/v1/messages", "/v1/messages/count_tokens", "/api/ai-chat/messages", "/api/proxy-token"]) {
        const response = await app.inject({
          method: "POST", url, headers: { "x-api-key": readToken }, payload: {},
        });
        expect(response.statusCode).toBe(403);
        expect(response.json().error.type).toBe("permission_error");
        if (url.startsWith("/v1/messages")) expect(response.json().type).toBe("error");
      }
      expect(fetchMock).not.toHaveBeenCalled();

      for (const token of [writeToken, adminToken, mixedToken]) {
        expect((await app.inject({
          method: "POST", url: "/v1/responses", headers: { "x-api-key": token },
          payload: { input: "Hello" },
        })).statusCode).toBe(200);
      }
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect((await app.inject({
        method: "GET", url: "/admin/workspaces", headers: { "x-api-key": adminToken },
      })).statusCode).toBe(403);
      expect((await app.inject({
        method: "POST", url: "/v1/responses", headers: { "x-api-key": "wks_invalid" }, payload: {},
      })).statusCode).toBe(401);
      expect((await app.inject({ method: "PATCH", url: "/scope-test", headers: adminHeaders })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/v1/models" })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("authenticates with workspace token", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl_test",
          object: "chat.completion",
          created: 1_718_000_000,
          model: "glm-5.1",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const app = createApp({ config: workspaceConfig, fetchFn: fetchMock as typeof fetch });

    try {
      // Create workspace
      const createResponse = await app.inject({
        method: "POST",
        url: "/admin/workspaces",
        headers: { "x-api-key": "admin-token" },
        payload: {
          name: "test-ws",
          displayName: "Test Workspace",
          ownerId: "user-1",
        },
      });
      const ws = createResponse.json();

      // Create token
      const tokenResponse = await app.inject({
        method: "POST",
        url: `/admin/workspaces/${ws.id}/tokens`,
        headers: { "x-api-key": "admin-token" },
        payload: {
          name: "test-token",
          scopes: ["read", "write"],
        },
      });
      const { token } = tokenResponse.json();

      // Use token to make request
      const response = await app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { "x-api-key": token },
        payload: { input: "Hello" },
      });

      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("enforces workspace allowedModels and aliases across inference surfaces, AI chat, and X-Workspace-Id", async () => {
    const secondModel = {
      ...baseConfig.models[0]!,
      name: "qwen-max",
      upstreamModel: "qwen-max-upstream",
      ownedBy: "alibaba",
    };
    const multiModelConfig: AppConfig = {
      ...workspaceConfig,
      defaultModel: "glm-5.1",
      models: [baseConfig.models[0]!, secondModel],
      modelChains: [
        {
          name: "fast",
          displayName: "Fast Chain",
          models: [
            { name: "qwen-max", modelConfig: { ...secondModel, status: "active" } },
            { name: "glm-5.1", modelConfig: { ...baseConfig.models[0]!, status: "active" } },
          ],
          retryOnRateLimit: true,
          retryOn5xx: true,
          retryOnTimeout: true,
          timeoutMs: 30_000,
          status: "active",
          createdAt: 1_718_000_000,
        },
      ],
    };

    const upstreamModelsSeen: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      upstreamModelsSeen.push(body.model as string);
      return new Response(
        JSON.stringify({
          id: "chatcmpl_test",
          object: "chat.completion",
          created: 1_718_000_000,
          model: body.model ?? "glm-5.1",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const app = createApp({ config: multiModelConfig, fetchFn: fetchMock as typeof fetch });

    try {
      const adminHeaders = { "x-api-key": "admin-token" };
      const wsRes = await app.inject({
        method: "POST",
        url: "/admin/workspaces",
        headers: adminHeaders,
        payload: { name: "tenant-a", displayName: "Tenant A", ownerId: "user-a" },
      });
      expect(wsRes.statusCode).toBe(201);
      const workspaceId = wsRes.json().id as string;

      const tokenRes = await app.inject({
        method: "POST",
        url: `/admin/workspaces/${workspaceId}/tokens`,
        headers: adminHeaders,
        payload: { name: "writer", scopes: ["write"] },
      });
      expect(tokenRes.statusCode).toBe(201);
      const wsToken = tokenRes.json().token as string;
      const wsHeaders = { "x-api-key": wsToken };

      // 1. Default empty allowedModels allows any global model and expands aliases.
      const setAliasesRes = await app.inject({
        method: "PUT",
        url: `/admin/workspaces/${workspaceId}/aliases`,
        headers: adminHeaders,
        payload: { "gpt-4o": "qwen-max", "smart-chain": "chain-fast" },
      });
      expect(setAliasesRes.statusCode).toBe(200);

      const aliasOpenRes = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: wsHeaders,
        payload: { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
      });
      expect(aliasOpenRes.statusCode).toBe(200);
      expect(upstreamModelsSeen.at(-1)).toBe("qwen-max-upstream");

      // Prototype properties must never match as aliases.
      const protoRes = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: wsHeaders,
        payload: { model: "toString", messages: [{ role: "user", content: "hi" }] },
      });
      expect(protoRes.statusCode).toBe(404);

      // 2. Restrict allowedModels to ["qwen-max", "chain-fast"] (note: global defaultModel "glm-5.1" is NOT allowed).
      const setModelsRes = await app.inject({
        method: "PUT",
        url: `/admin/workspaces/${workspaceId}/models`,
        headers: adminHeaders,
        payload: {
          allowedModels: ["qwen-max", "chain-fast"],
          aliases: { "gpt-4o": "qwen-max", "smart-chain": "chain-fast" },
        },
      });
      expect(setModelsRes.statusCode).toBe(200);

      // Allowed direct model and alias -> 200
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/v1/responses",
            headers: wsHeaders,
            payload: { model: "qwen-max", input: "hello" },
          })
        ).statusCode,
      ).toBe(200);

      expect(
        (
          await app.inject({
            method: "POST",
            url: "/v1/responses",
            headers: wsHeaders,
            payload: { model: "gpt-4o", input: "hello via alias" },
          })
        ).statusCode,
      ).toBe(200);

      // Allowed chain via alias -> 200
      const chainAliasRes = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: wsHeaders,
        payload: { model: "smart-chain", messages: [{ role: "user", content: "hi" }] },
      });
      expect(chainAliasRes.statusCode).toBe(200);
      expect(chainAliasRes.headers["x-chain-model"]).toBe("chain-fast");

      // Disallowed explicit model across all inference surfaces + count_tokens -> 403 permission_error
      const gwDenied = await app.inject({
        method: "POST",
        url: "/responses",
        headers: wsHeaders,
        payload: { model: "glm-5.1", input: "blocked" },
      });
      expect(gwDenied.statusCode).toBe(403);
      expect(gwDenied.json()).toEqual({
        error: "Model `glm-5.1` is not allowed for this workspace.",
        type: "permission_error",
      });

      const oaDenied = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: wsHeaders,
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "blocked" }] },
      });
      expect(oaDenied.statusCode).toBe(403);
      expect(oaDenied.json()).toEqual({
        error: {
          message: "Model `glm-5.1` is not allowed for this workspace.",
          type: "permission_error",
        },
      });

      const anthDenied = await app.inject({
        method: "POST",
        url: "/v1/messages",
        headers: wsHeaders,
        payload: {
          model: "glm-5.1",
          max_tokens: 64,
          messages: [{ role: "user", content: "blocked" }],
        },
      });
      expect(anthDenied.statusCode).toBe(403);
      expect(anthDenied.json()).toEqual({
        type: "error",
        error: {
          type: "permission_error",
          message: "Model `glm-5.1` is not allowed for this workspace.",
        },
      });

      const countTokensDenied = await app.inject({
        method: "POST",
        url: "/v1/messages/count_tokens",
        headers: wsHeaders,
        payload: {
          model: "glm-5.1",
          messages: [{ role: "user", content: "blocked" }],
        },
      });
      expect(countTokensDenied.statusCode).toBe(403);
      expect(countTokensDenied.json()).toEqual({
        type: "error",
        error: {
          type: "permission_error",
          message: "Model `glm-5.1` is not allowed for this workspace.",
        },
      });

      const countTokensAllowed = await app.inject({
        method: "POST",
        url: "/v1/messages/count_tokens",
        headers: wsHeaders,
        payload: {
          model: "gpt-4o",
          messages: [{ role: "user", content: "allowed via alias" }],
        },
      });
      expect(countTokensAllowed.statusCode).toBe(200);
      expect(countTokensAllowed.json().input_tokens).toBeGreaterThan(0);

      // 3. Omitted model when global defaultModel ("glm-5.1") is not in allowedModels -> 403 (no silent fallback)
      const omittedDenied = await app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: wsHeaders,
        payload: { input: "no model specified" },
      });
      expect(omittedDenied.statusCode).toBe(403);
      expect(omittedDenied.json()).toEqual({
        error: "Model `glm-5.1` is not allowed for this workspace.",
        type: "permission_error",
      });

      // 4. X-Workspace-Id header path with gateway token also enforces workspace model config
      const headerDenied = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { ...adminHeaders, "x-workspace-id": workspaceId },
        payload: { model: "glm-5.1", messages: [{ role: "user", content: "blocked" }] },
      });
      expect(headerDenied.statusCode).toBe(403);
      expect(headerDenied.json().error.type).toBe("permission_error");

      const headerAllowed = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { ...adminHeaders, "x-workspace-id": workspaceId },
        payload: { model: "gpt-4o", messages: [{ role: "user", content: "allowed" }] },
      });
      expect(headerAllowed.statusCode).toBe(200);

      // 4b. Unauthenticated X-Workspace-Id probes return 401 (no workspace enumeration),
      // matching X-Workspace-Id with a workspace token is allowed, and mismatched
      // X-Workspace-Id with a workspace token is rejected with 403 permission_error.
      const unauthProbe = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { "x-workspace-id": "non-existent-workspace" },
        payload: { model: "gpt-4o", messages: [{ role: "user", content: "probe" }] },
      });
      expect(unauthProbe.statusCode).toBe(401);
      expect(unauthProbe.json().error.type).toBe("authentication_error");

      const matchingHeaderWithToken = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { ...wsHeaders, "x-workspace-id": workspaceId },
        payload: { model: "gpt-4o", messages: [{ role: "user", content: "same ws" }] },
      });
      expect(matchingHeaderWithToken.statusCode).toBe(200);

      const mismatchedOpenAi = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { ...wsHeaders, "x-workspace-id": "other-workspace-id" },
        payload: { model: "gpt-4o", messages: [{ role: "user", content: "spoof" }] },
      });
      expect(mismatchedOpenAi.statusCode).toBe(403);
      expect(mismatchedOpenAi.json()).toEqual({
        error: {
          message: "X-Workspace-Id header does not match the authenticated workspace token.",
          type: "permission_error",
        },
      });

      const mismatchedAnthropic = await app.inject({
        method: "POST",
        url: "/v1/messages",
        headers: { ...wsHeaders, "x-workspace-id": "other-workspace-id" },
        payload: { model: "gpt-4o", max_tokens: 64, messages: [{ role: "user", content: "spoof" }] },
      });
      expect(mismatchedAnthropic.statusCode).toBe(403);
      expect(mismatchedAnthropic.json()).toEqual({
        type: "error",
        error: {
          type: "permission_error",
          message: "X-Workspace-Id header does not match the authenticated workspace token.",
        },
      });

      // 5. Discovery routes remain global and unfiltered (even if X-Workspace-Id is sent)
      const modelsRes = await app.inject({
        method: "GET",
        url: "/v1/models",
        headers: { ...wsHeaders, "x-workspace-id": "non-existent-workspace" },
      });
      expect(modelsRes.statusCode).toBe(200);
      expect(modelsRes.json().data.map((m: { id: string }) => m.id)).toEqual([
        "glm-5.1",
        "qwen-max",
        "chain-fast",
      ]);

      // 6. Admin workspace member creation (POST /admin/workspaces/:id/members) and query validation
      const addMemberRes = await app.inject({
        method: "POST",
        url: `/admin/workspaces/${workspaceId}/members`,
        headers: adminHeaders,
        payload: { userId: "alice", role: "member" },
      });
      expect(addMemberRes.statusCode).toBe(201);
      expect(addMemberRes.json()).toMatchObject({
        workspaceId,
        userId: "alice",
        role: "member",
      });

      const listMembersRes = await app.inject({
        method: "GET",
        url: `/admin/workspaces/${workspaceId}/members?limit=10&offset=0`,
        headers: adminHeaders,
      });
      expect(listMembersRes.statusCode).toBe(200);
      expect(listMembersRes.json().data.map((m: { userId: string }) => m.userId)).toContain("alice");

      for (const badUrl of [
        "/admin/workspaces?status=unknown",
        "/admin/workspaces?limit=0",
        "/admin/workspaces?offset=-1",
        `/admin/workspaces/${workspaceId}/tokens?limit=abc`,
        `/admin/workspaces/${workspaceId}/members?offset=bad`,
        `/admin/workspaces/${workspaceId}/usage?periodStart=not-a-date`,
        `/admin/workspaces/${workspaceId}/usage/daily?periodStart=2026-02-01T00:00:00Z&periodEnd=2026-01-01T00:00:00Z`,
        `/admin/workspaces/${workspaceId}/usage/models?periodEnd=invalid`,
      ]) {
        const badRes = await app.inject({
          method: "GET",
          url: badUrl,
          headers: adminHeaders,
        });
        expect(badRes.statusCode, `Expected 400 for ${badUrl}`).toBe(400);
      }
    } finally {
      await app.close();
    }
  });

  it("rejects non-wks credentials and unauthenticated X-Workspace-Id when gatewayAuthToken is unset, and deduplicates validateToken under rate limiting", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl_ws_only",
          object: "chat.completion",
          created: 1_718_000_000,
          model: "glm-5.1",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const validateSpy = vi.spyOn(InMemoryWorkspaceStorage.prototype, "validateToken");
    const adminKey = "admin-only-credential";
    const wsOnlyConfig: AppConfig = {
      ...baseConfig,
      workspace: { enabled: true },
      adminAuthToken: adminKey,
      rateLimitRpm: 2,
    };
    const app = createApp({
      config: wsOnlyConfig,
      fetchFn: fetchMock as typeof fetch,
    });

    try {
      const wsRes = await app.inject({
        method: "POST",
        url: "/admin/workspaces",
        headers: { "x-api-key": adminKey },
        payload: {
          name: "ws-only",
          displayName: "WS Only",
          ownerId: "owner-1",
        },
      });
      expect(wsRes.statusCode).toBe(201);
      const ws = wsRes.json() as { id: string };

      const issuedRes = await app.inject({
        method: "POST",
        url: `/admin/workspaces/${ws.id}/tokens`,
        headers: { "x-api-key": adminKey },
        payload: {
          name: "writer",
          scopes: ["write"],
        },
      });
      expect(issuedRes.statusCode).toBe(201);
      const issued = issuedRes.json() as { token: string };

      const nonWksRes = await app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { "x-api-key": "non-wks-credential" },
        payload: { input: "Hello" },
      });
      expect(nonWksRes.statusCode).toBe(401);

      const unauthWsHeaderRes = await app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { "x-workspace-id": ws.id },
        payload: { input: "Hello" },
      });
      expect(unauthWsHeaderRes.statusCode).toBe(401);

      validateSpy.mockClear();
      const firstValid = await app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { "x-api-key": issued.token },
        payload: { input: "Hello" },
      });
      expect(firstValid.statusCode).toBe(200);
      expect(validateSpy).toHaveBeenCalledTimes(1);

      const secondValid = await app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { "x-api-key": issued.token },
        payload: { input: "Hello" },
      });
      expect(secondValid.statusCode).toBe(200);
      expect(validateSpy).toHaveBeenCalledTimes(2);

      const thirdRateLimited = await app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { "x-api-key": issued.token },
        payload: { input: "Hello" },
      });
      expect(thirdRateLimited.statusCode).toBe(429);
    } finally {
      validateSpy.mockRestore();
      await app.close();
    }
  });

  it("purges workspace credentials on deletion, bounds in-memory usage records, and protects workspace lifecycle/owner invariants", async () => {
    const boundedStorage = new InMemoryWorkspaceStorage({ maxUsageRecords: 2 });
    const boundedWs = await boundedStorage.createWorkspace({
      name: "bounded-ws",
      displayName: "Bounded",
      ownerId: "owner-1",
    });
    await boundedStorage.recordUsage({
      workspaceId: boundedWs.id,
      model: "glm-5.1",
      route: "/v1/responses",
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      estimatedCostUsd: 0.001,
    });
    await boundedStorage.recordUsage({
      workspaceId: boundedWs.id,
      model: "glm-5.1",
      route: "/v1/responses",
      promptTokens: 20,
      completionTokens: 10,
      totalTokens: 30,
      estimatedCostUsd: 0.002,
    });
    await boundedStorage.recordUsage({
      workspaceId: boundedWs.id,
      model: "glm-5.1",
      route: "/v1/responses",
      promptTokens: 40,
      completionTokens: 20,
      totalTokens: 60,
      estimatedCostUsd: 0.004,
    });
    const boundedSummary = await boundedStorage.getUsageSummary(
      boundedWs.id,
      "2000-01-01T00:00:00Z",
      "2099-12-31T23:59:59Z",
    );
    expect(boundedSummary.totalRequests).toBe(2);
    expect(boundedSummary.totalTokens).toBe(90);

    const app = createApp({ config: workspaceConfig });

    try {
      const adminHeaders = { "x-api-key": "admin-token" };
      const createRes = await app.inject({
        method: "POST",
        url: "/admin/workspaces",
        headers: adminHeaders,
        payload: {
          name: "lifecycle-ws",
          displayName: "Lifecycle Workspace",
          ownerId: "owner-user",
        },
      });
      expect(createRes.statusCode).toBe(201);
      const ws = createRes.json() as { id: string };

      const emptyUpdateRes = await app.inject({
        method: "PUT",
        url: `/admin/workspaces/${ws.id}`,
        headers: adminHeaders,
        payload: {},
      });
      expect(emptyUpdateRes.statusCode).toBe(400);

      const demoteOwnerPost = await app.inject({
        method: "POST",
        url: `/admin/workspaces/${ws.id}/members`,
        headers: adminHeaders,
        payload: { userId: "owner-user", role: "viewer" },
      });
      expect(demoteOwnerPost.statusCode).toBe(400);

      const demoteOwnerPut = await app.inject({
        method: "PUT",
        url: `/admin/workspaces/${ws.id}/members/owner-user`,
        headers: adminHeaders,
        payload: { role: "member" },
      });
      expect(demoteOwnerPut.statusCode).toBe(400);

      const removeOwnerRes = await app.inject({
        method: "DELETE",
        url: `/admin/workspaces/${ws.id}/members/owner-user`,
        headers: adminHeaders,
      });
      expect(removeOwnerRes.statusCode).toBe(400);

      const credRes = await app.inject({
        method: "POST",
        url: `/admin/workspaces/${ws.id}/tokens`,
        headers: adminHeaders,
        payload: { name: "active-cred", scopes: ["read"] },
      });
      expect(credRes.statusCode).toBe(201);

      const suspendRes = await app.inject({
        method: "PUT",
        url: `/admin/workspaces/${ws.id}`,
        headers: adminHeaders,
        payload: { status: "suspended" },
      });
      expect(suspendRes.statusCode).toBe(200);

      const suspendedCredRes = await app.inject({
        method: "POST",
        url: `/admin/workspaces/${ws.id}/tokens`,
        headers: adminHeaders,
        payload: { name: "suspended-cred", scopes: ["read"] },
      });
      expect(suspendedCredRes.statusCode).toBe(400);

      const deleteRes = await app.inject({
        method: "DELETE",
        url: `/admin/workspaces/${ws.id}`,
        headers: adminHeaders,
      });
      expect(deleteRes.statusCode).toBe(204);

      const listCredsAfterDelete = await app.inject({
        method: "GET",
        url: `/admin/workspaces/${ws.id}/tokens`,
        headers: adminHeaders,
      });
      expect(listCredsAfterDelete.statusCode).toBe(200);
      expect(listCredsAfterDelete.json().data).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
