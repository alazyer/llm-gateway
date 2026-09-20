import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, openDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import { DbWorkspaceStorage } from "../src/workspace/storage.js";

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
