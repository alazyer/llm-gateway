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

beforeEach(() => {
  closeDatabase();
  tempDir = join(
    tmpdir(),
    `llm-gateway-ws-persistence-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  dbPath = join(tempDir, "test.db");
});

afterEach(() => {
  closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

/** Open the DB at the shared path and run migrations. */
function openAndMigrate(): void {
  const db = openDatabase({ GATEWAY_DB_PATH: dbPath });
  runMigrations(db, allMigrations);
}

describe("DbWorkspaceStorage — restart persistence", () => {
  it("workspace, tokens, and usage survive a restart", () => {
    // Instance A: create workspace + token + usage.
    openAndMigrate();
    const storageA = new DbWorkspaceStorage();
    const ws = storageA.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const { token, record } = storageA.createToken({
      workspaceId: ws.id,
      name: "live-token",
      scopes: ["read", "write"],
    });
    storageA.recordUsage({
      workspaceId: ws.id,
      model: "glm-5.1",
      route: "/v1/responses",
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      estimatedCostUsd: 0.001,
    });
    storageA.recordUsage({
      workspaceId: ws.id,
      model: "glm-5.1",
      route: "/v1/chat/completions",
      promptTokens: 200,
      completionTokens: 100,
      totalTokens: 300,
      estimatedCostUsd: 0.002,
    });

    // Restart: close the singleton, reopen at the SAME path, build instance B.
    closeDatabase();
    openAndMigrate();
    const storageB = new DbWorkspaceStorage();

    // Workspace survives.
    const found = storageB.getWorkspace(ws.id);
    expect(found).toBeDefined();
    expect(found?.name).toBe("ws1");
    expect(found?.ownerId).toBe("u1");

    // Live token survives and still validates.
    const tokens = storageB.listTokens(ws.id);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.id).toBe(record.id);
    const validated = storageB.validateToken(token);
    expect(validated).toBeDefined();
    expect(validated?.id).toBe(record.id);

    // Usage totals survive the restart.
    const summary = storageB.getUsageSummary(ws.id, "2000-01-01T00:00:00Z", "2099-12-31T23:59:59Z");
    expect(summary.totalRequests).toBe(2);
    expect(summary.totalPromptTokens).toBe(300);
    expect(summary.totalCompletionTokens).toBe(150);
    expect(summary.totalTokens).toBe(450);
    expect(summary.estimatedCostUsd).toBeCloseTo(0.003, 6);
  });

  it("a revoked token stays revoked after restart (durable revocation)", () => {
    // Instance A: create + revoke.
    openAndMigrate();
    const storageA = new DbWorkspaceStorage();
    const ws = storageA.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const { token, record } = storageA.createToken({
      workspaceId: ws.id,
      name: "doomed",
      scopes: ["read"],
    });
    expect(storageA.revokeToken(ws.id, record.id)).toBe(true);

    // Restart.
    closeDatabase();
    openAndMigrate();
    const storageB = new DbWorkspaceStorage();

    // Token is gone — validation fails and listing excludes it.
    expect(storageB.validateToken(token)).toBeUndefined();
    expect(storageB.listTokens(ws.id)).toHaveLength(0);
  });
});
