import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, openDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import { DbWorkspaceStorage } from "../src/workspace/storage.js";
import { createApp } from "../src/app.js";
import { loadConfigForRuntime } from "../src/config.js";
import { applyDatabaseFallbackConfig } from "../src/runtime-config.js";
import { updateGatewayConfig } from "../src/db/repository.js";

let tempDir = "";
let dbPath = "";

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(
    tmpdir(),
    `llm-gateway-ws-persistence-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  dbPath = join(tempDir, "test.db");
});

afterEach(async () => {
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

/** Open the DB at the shared path and run migrations. */
async function openAndMigrate(): Promise<void> {
  const db = openDatabase({ GATEWAY_DB_PATH: dbPath });
  await runMigrations(db, allMigrations);
}

describe("DbWorkspaceStorage — restart persistence", () => {
  for (const backend of ["db", "memory"] as const) {
    it(`selects the ${backend} backend through runtime startup across restarts`, async () => {
      const env: NodeJS.ProcessEnv = {
        LOG_LEVEL: "silent",
        TEST_GATEWAY_TOKEN: "gateway-secret",
        WORKSPACE_STORAGE_BACKEND: backend,
      };
      await openAndMigrate();
      const initial = loadConfigForRuntime(env);
      await applyDatabaseFallbackConfig(initial.config, initial.sourcePresence, env);
      await updateGatewayConfig({ workspace_enabled: 1, gateway_auth_token_env: "TEST_GATEWAY_TOKEN" });

      async function boot() {
        const loaded = loadConfigForRuntime(env);
        const config = await applyDatabaseFallbackConfig(loaded.config, loaded.sourcePresence, env);
        return createApp({ config });
      }

      let app = await boot();
      try {
        const adminHeaders = { "x-api-key": "gateway-secret" };
        const created = await app.inject({
          method: "POST", url: "/admin/workspaces", headers: adminHeaders,
          payload: { name: "ws", displayName: "Workspace", ownerId: "owner" },
        });
        expect(created.statusCode).toBe(201);
        const workspaceId = created.json().id as string;
        const tokenResponse = await app.inject({
          method: "POST", url: `/admin/workspaces/${workspaceId}/tokens`, headers: adminHeaders,
          payload: { name: "client", scopes: ["read", "write"] },
        });
        expect(tokenResponse.statusCode).toBe(201);
        const { token, id: tokenId } = tokenResponse.json() as { token: string; id: string };
        const readTokenResponse = await app.inject({
          method: "POST", url: `/admin/workspaces/${workspaceId}/tokens`, headers: adminHeaders,
          payload: { name: "reader", scopes: ["read"] },
        });
        expect(readTokenResponse.statusCode).toBe(201);
        const readToken = readTokenResponse.json().token as string;

        await app.close();
        await closeDatabase();
        await openAndMigrate();
        app = await boot();

        const workspace = await app.inject({
          method: "GET", url: `/admin/workspaces/${workspaceId}`, headers: adminHeaders,
        });
        const sessionList = () => app.inject({
          method: "GET", url: "/api/ai-chat/sessions",
          headers: { "x-api-key": token, "x-user-id": "owner" },
        });
        expect(workspace.statusCode).toBe(backend === "db" ? 200 : 404);
        expect((await sessionList()).statusCode).toBe(backend === "db" ? 200 : 401);

        if (backend === "db") {
          expect((await app.inject({
            method: "POST", url: "/v1/responses", headers: { "x-api-key": readToken },
            payload: { input: "Hello" },
          })).statusCode).toBe(403);
          expect((await app.inject({
            method: "PUT",
            url: `/admin/workspaces/${workspaceId}/models`,
            headers: adminHeaders,
            payload: {
              allowedModels: ["allowed-only"],
              aliases: { "blocked-alias": "disallowed-target" },
            },
          })).statusCode).toBe(200);
          await app.close();
          await closeDatabase();
          await openAndMigrate();
          app = await boot();
          const deniedModelRes = await app.inject({
            method: "POST",
            url: "/v1/responses",
            headers: { "x-api-key": token },
            payload: { model: "blocked-alias", input: "Hello" },
          });
          expect(deniedModelRes.statusCode).toBe(403);
          expect(deniedModelRes.json()).toEqual({
            error: "Model `disallowed-target` is not allowed for this workspace.",
            type: "permission_error",
          });
          expect((await app.inject({
            method: "DELETE", url: `/admin/workspaces/${workspaceId}/tokens/${tokenId}`, headers: adminHeaders,
          })).statusCode).toBe(204);
          await app.close();
          await closeDatabase();
          await openAndMigrate();
          app = await boot();
          expect((await sessionList()).statusCode).toBe(401);
        }
      } finally {
        await app.close();
      }
    });
  }

  it("workspace, tokens, and usage survive a restart", async () => {
    // Instance A: create workspace + token + usage.
    await openAndMigrate();
    const storageA = new DbWorkspaceStorage();
    const ws = await storageA.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const { token, record } = await storageA.createToken({
      workspaceId: ws.id,
      name: "live-token",
      scopes: ["read", "write"],
    });
    await storageA.recordUsage({
      workspaceId: ws.id,
      model: "glm-5.1",
      route: "/v1/responses",
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      estimatedCostUsd: 0.001,
    });
    await storageA.recordUsage({
      workspaceId: ws.id,
      model: "glm-5.1",
      route: "/v1/chat/completions",
      promptTokens: 200,
      completionTokens: 100,
      totalTokens: 300,
      estimatedCostUsd: 0.002,
    });

    // Restart: close the singleton, reopen at the SAME path, build instance B.
    await closeDatabase();
    await openAndMigrate();
    const storageB = new DbWorkspaceStorage();

    // Workspace survives.
    const found = await storageB.getWorkspace(ws.id);
    expect(found).toBeDefined();
    expect(found?.name).toBe("ws1");
    expect(found?.ownerId).toBe("u1");

    // Live token survives and still validates.
    const tokens = await storageB.listTokens(ws.id);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.id).toBe(record.id);
    const validated = await storageB.validateToken(token);
    expect(validated).toBeDefined();
    expect(validated?.id).toBe(record.id);

    // Usage totals survive the restart.
    const summary = await storageB.getUsageSummary(ws.id, "2000-01-01T00:00:00Z", "2099-12-31T23:59:59Z");
    expect(summary.totalRequests).toBe(2);
    expect(summary.totalPromptTokens).toBe(300);
    expect(summary.totalCompletionTokens).toBe(150);
    expect(summary.totalTokens).toBe(450);
    expect(summary.estimatedCostUsd).toBeCloseTo(0.003, 6);
  });

  it("a revoked token stays revoked after restart (durable revocation)", async () => {
    // Instance A: create a doomed token plus a control token that should keep
    // working, then revoke only the doomed one. The control proves the reload
    // didn't nuke unrelated state; the doomed one proves revocation persisted.
    await openAndMigrate();
    const storageA = new DbWorkspaceStorage();
    const ws = await storageA.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const { token: revokedToken, record: revokedRecord } = await storageA.createToken({
      workspaceId: ws.id,
      name: "doomed",
      scopes: ["read"],
    });
    const { token: liveToken, record: liveRecord } = await storageA.createToken({
      workspaceId: ws.id,
      name: "survivor",
      scopes: ["read", "write"],
    });

    // Both tokens validate before revocation.
    expect(await storageA.validateToken(revokedToken)).toBeDefined();
    expect(await storageA.validateToken(liveToken)).toBeDefined();

    // Revoke only the doomed token.
    expect(await storageA.revokeToken(ws.id, revokedRecord.id)).toBe(true);

    // Restart: close the singleton, reopen at the SAME path, build instance B.
    // The DB file is the only shared state — instance B holds none of A's maps.
    await closeDatabase();
    await openAndMigrate();
    const storageB = new DbWorkspaceStorage();

    // Revoked token stays revoked — no resurrection across the reload.
    expect(await storageB.validateToken(revokedToken)).toBeUndefined();

    // The control token still validates after the restart.
    const survivor = await storageB.validateToken(liveToken);
    expect(survivor).toBeDefined();
    expect(survivor?.id).toBe(liveRecord.id);

    // Listing reflects exactly the surviving token — the revoked one is gone.
    const remaining = await storageB.listTokens(ws.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.id).toBe(liveRecord.id);
  });
});
