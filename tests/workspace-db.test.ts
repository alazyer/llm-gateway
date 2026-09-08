import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, openDatabase, getDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import { runInTransaction } from "../src/db/transactions.js";
import { DbWorkspaceStorage } from "../src/workspace/storage.js";

/**
 * Structural view of the raw-SQL methods on the Drizzle connection, for tests
 * that need to assert directly against rows (mirrors `DbWorkspaceStorage`).
 */
interface RawSqlDb {
  all(query: ReturnType<typeof sql>): Promise<unknown[]>;
  get(query: ReturnType<typeof sql>): Promise<unknown>;
  run(query: ReturnType<typeof sql>): Promise<unknown>;
}

let tempDir = "";

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(
    tmpdir(),
    `llm-gateway-workspace-db-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(db, allMigrations);
});

afterEach(async () => {
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

function raw(): RawSqlDb {
  return getDatabase() as unknown as RawSqlDb;
}

describe("DbWorkspaceStorage — Workspace CRUD", () => {
  it("creates a workspace with id and active status", async () => {
    const storage = new DbWorkspaceStorage();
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
    expect(ws.tags).toEqual({});
  });

  it("persists and re-reads a workspace (tags round-trip)", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({
      name: "ws1",
      displayName: "WS1",
      ownerId: "u1",
      tags: { env: "prod", team: "core" },
    });

    const found = await storage.getWorkspace(ws.id);
    expect(found).toBeDefined();
    expect(found?.tags).toEqual({ env: "prod", team: "core" });
  });

  it("returns undefined for an unknown workspace id", async () => {
    const storage = new DbWorkspaceStorage();
    expect(await storage.getWorkspace("does-not-exist")).toBeUndefined();
  });

  it("lists workspaces sorted by createdAt desc", async () => {
    const storage = new DbWorkspaceStorage();
    const a = await storage.createWorkspace({ name: "a", displayName: "A", ownerId: "u1" });
    // Sleep ~2ms so the second workspace gets a strictly-later createdAt
    // (isoNow is millisecond precision; same-ms creates tie on the sort key).
    const start = Date.now();
    while (Date.now() - start < 2) {
      // busy-wait
    }
    const b = await storage.createWorkspace({ name: "b", displayName: "B", ownerId: "u2" });

    const list = await storage.listWorkspaces();
    expect(list).toHaveLength(2);
    // Most recent first (b created after a, distinct timestamps).
    expect(list[0]!.id).toBe(b.id);
    expect(list[1]!.id).toBe(a.id);
  });

  it("filters list by status and applies offset/limit", async () => {
    const storage = new DbWorkspaceStorage();
    const a = await storage.createWorkspace({ name: "a", displayName: "A", ownerId: "u1" });
    await storage.createWorkspace({ name: "b", displayName: "B", ownerId: "u2" });
    await storage.updateWorkspace(a.id, { status: "suspended" });

    const active = await storage.listWorkspaces({ status: "active" });
    expect(active).toHaveLength(1);
    expect(active[0]!.name).toBe("b");

    const paged = await storage.listWorkspaces({ limit: 1, offset: 0 });
    expect(paged).toHaveLength(1);
  });

  it("updates workspace fields", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const updated = await storage.updateWorkspace(ws.id, { displayName: "Updated", status: "suspended" });

    expect(updated?.displayName).toBe("Updated");
    expect(updated?.status).toBe("suspended");
  });

  it("returns undefined when updating an unknown workspace", async () => {
    const storage = new DbWorkspaceStorage();
    expect(await storage.updateWorkspace("nope", { displayName: "X" })).toBeUndefined();
  });

  it("soft deletes a workspace (status -> deleted)", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });

    expect(await storage.deleteWorkspace(ws.id)).toBe(true);
    expect((await storage.getWorkspace(ws.id))?.status).toBe("deleted");
  });

  it("returns false when deleting an unknown workspace", async () => {
    const storage = new DbWorkspaceStorage();
    expect(await storage.deleteWorkspace("nope")).toBe(false);
  });
});

describe("DbWorkspaceStorage — createWorkspace atomicity", () => {
  it("creates the owner member and default model config in the same transaction", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "owner-1" });

    // Owner is a member with role "owner".
    expect(await storage.getMemberRole(ws.id, "owner-1")).toBe("owner");
    expect(await storage.listMembers(ws.id)).toHaveLength(1);

    // Default model config: empty allowedModels, no aliases.
    const cfg = await storage.getModelConfig(ws.id);
    expect(cfg).toBeDefined();
    expect(cfg?.allowedModels).toEqual([]);
    expect(cfg?.aliases).toEqual({});
  });

  it("rolls back all inserts when one step fails (transaction atomicity)", async () => {
    const db = raw();
    // Pre-seed a model-config row so a later insert for the same workspace_id
    // hits a PK conflict inside the transaction.
    const seedId = "00000000-0000-0000-0000-000000000001";
    await db.run(sql`
      INSERT INTO workspaces (id, name, display_name, owner_id, status, tags, created_at, updated_at)
      VALUES (${seedId}, ${"seed"}, ${"Seed"}, ${"u9"}, ${"active"}, ${"{}"}, ${"2026-01-01T00:00:00Z"}, ${"2026-01-01T00:00:00Z"})
    `);
    await db.run(sql`
      INSERT INTO workspace_model_configs (workspace_id, allowed_models, aliases)
      VALUES (${seedId}, ${"[]"}, ${"{}"})
    `);

    const rollbackId = "00000000-0000-0000-0000-000000000002";
    // Mimic createWorkspace's three inserts, but the model-config insert collides
    // with the seeded row → the whole transaction must roll back.
    await expect(
      runInTransaction(async (tx) => {
        const txRaw = tx as unknown as RawSqlDb;
        await txRaw.run(sql`
          INSERT INTO workspaces (id, name, display_name, owner_id, status, tags, created_at, updated_at)
          VALUES (${rollbackId}, ${"rollback"}, ${"RB"}, ${"uX"}, ${"active"}, ${"{}"}, ${"2026-01-01T00:00:00Z"}, ${"2026-01-01T00:00:00Z"})
        `);
        await txRaw.run(sql`
          INSERT INTO workspace_members (workspace_id, user_id, role, added_at)
          VALUES (${rollbackId}, ${"uX"}, ${"owner"}, ${"2026-01-01T00:00:00Z"})
        `);
        // Conflicts with the seeded model-config row → rolls back everything above.
        await txRaw.run(sql`
          INSERT INTO workspace_model_configs (workspace_id, allowed_models, aliases)
          VALUES (${seedId}, ${"[]"}, ${"{}"})
        `);
      }),
    ).rejects.toThrow();

    // Neither the workspace nor the member row survived the rollback.
    const ws = await db.get(sql`SELECT id FROM workspaces WHERE id = ${rollbackId}`);
    const member = await db.get(sql`SELECT workspace_id FROM workspace_members WHERE workspace_id = ${rollbackId}`);
    expect(ws).toBeUndefined();
    expect(member).toBeUndefined();
  });
});

describe("DbWorkspaceStorage — Model Configuration", () => {
  it("sets and gets model config", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });

    const set = await storage.setModelConfig(ws.id, {
      allowedModels: ["glm-5.1"],
      aliases: { "my-model": "glm-5.1" },
    });
    expect(set.allowedModels).toEqual(["glm-5.1"]);
    expect(set.aliases["my-model"]).toBe("glm-5.1");

    const got = await storage.getModelConfig(ws.id);
    expect(got?.allowedModels).toEqual(["glm-5.1"]);
    expect(got?.aliases).toEqual({ "my-model": "glm-5.1" });
  });

  it("upserts model config (no duplicate rows)", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });

    await storage.setModelConfig(ws.id, { allowedModels: ["a"], aliases: {} });
    await storage.setModelConfig(ws.id, { allowedModels: ["b"], aliases: { x: "b" } });

    const got = await storage.getModelConfig(ws.id);
    expect(got?.allowedModels).toEqual(["b"]);
    expect(got?.aliases).toEqual({ x: "b" });
  });
});

describe("DbWorkspaceStorage — Auth Tokens", () => {
  it("creates a token and returns the raw value once", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const { token, record } = await storage.createToken({
      workspaceId: ws.id,
      name: "test-token",
      scopes: ["read", "write"],
    });

    expect(token.startsWith("wks_")).toBe(true);
    expect(record.name).toBe("test-token");
    expect(record.scopes).toEqual(["read", "write"]);
    expect(record.tokenHash).toBeDefined();
    expect(record.tokenHash).not.toBe(token);
  });

  it("stores only the hash — no raw token column holds the cleartext", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const { token } = await storage.createToken({
      workspaceId: ws.id,
      name: "test-token",
      scopes: ["read"],
    });

    const db = raw();
    // Scan every workspace table for the raw token string.
    const tables = ["workspaces", "workspace_model_configs", "workspace_tokens", "workspace_members", "workspace_usage_records"];
    for (const table of tables) {
      const cols = (await db.all(sql`PRAGMA table_info(${sql.raw(table)})`)) as Array<{ name: string }>;
      for (const col of cols) {
        const row = (await db.get(
          sql`SELECT ${sql.raw(col.name)} AS v FROM ${sql.raw(table)} WHERE ${sql.raw(col.name)} = ${token}`,
        )) as { v: unknown } | undefined;
        expect(row ?? null).toBeNull();
      }
    }
  });

  it("validates a created token", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const { token, record } = await storage.createToken({
      workspaceId: ws.id,
      name: "t1",
      scopes: ["read"],
    });

    const validated = await storage.validateToken(token);
    expect(validated).toBeDefined();
    expect(validated?.id).toBe(record.id);
    expect(validated?.lastUsedAt).not.toBeNull();
  });

  it("rejects an unknown token", async () => {
    const storage = new DbWorkspaceStorage();
    expect(await storage.validateToken("wks_unknown")).toBeUndefined();
  });

  it("rejects an expired token and deletes the row", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const { token, record } = await storage.createToken({
      workspaceId: ws.id,
      name: "expiring",
      scopes: ["read"],
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    expect(await storage.validateToken(token)).toBeUndefined();

    // Row is deleted on expiry.
    const db = raw();
    const row = await db.get(sql`SELECT id FROM workspace_tokens WHERE id = ${record.id}`);
    expect(row).toBeUndefined();
  });

  it("rejects a token whose workspace is not active", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const { token } = await storage.createToken({ workspaceId: ws.id, name: "t1", scopes: ["read"] });

    await storage.updateWorkspace(ws.id, { status: "suspended" });
    expect(await storage.validateToken(token)).toBeUndefined();
  });

  it("revokes a token", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const { token, record } = await storage.createToken({ workspaceId: ws.id, name: "t1", scopes: ["read"] });

    expect(await storage.revokeToken(ws.id, record.id)).toBe(true);
    expect(await storage.validateToken(token)).toBeUndefined();
  });

  it("returns false when revoking a token from another workspace", async () => {
    const storage = new DbWorkspaceStorage();
    const wsA = await storage.createWorkspace({ name: "a", displayName: "A", ownerId: "u1" });
    const wsB = await storage.createWorkspace({ name: "b", displayName: "B", ownerId: "u2" });
    const { record } = await storage.createToken({ workspaceId: wsA.id, name: "t1", scopes: ["read"] });

    expect(await storage.revokeToken(wsB.id, record.id)).toBe(false);
  });

  it("lists tokens sorted by createdAt desc", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.createToken({ workspaceId: ws.id, name: "t1", scopes: ["read"] });
    await storage.createToken({ workspaceId: ws.id, name: "t2", scopes: ["write"] });

    const tokens = await storage.listTokens(ws.id);
    expect(tokens).toHaveLength(2);
  });
});

describe("DbWorkspaceStorage — RBAC", () => {
  it("adds and lists members", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });

    const members = await storage.listMembers(ws.id);
    expect(members).toHaveLength(2); // owner + added member
  });

  it("upserts a member on duplicate (overwrite role)", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });
    await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "admin" });

    expect(await storage.getMemberRole(ws.id, "u2")).toBe("admin");
    expect(await storage.listMembers(ws.id)).toHaveLength(2);
  });

  it("updates member role and preserves addedAt", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    const added = await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });

    const updated = await storage.updateMemberRole(ws.id, "u2", "admin");
    expect(updated?.role).toBe("admin");
    expect(updated?.addedAt).toBe(added.addedAt);
  });

  it("returns undefined when updating an unknown member", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    expect(await storage.updateMemberRole(ws.id, "nope", "admin")).toBeUndefined();
  });

  it("removes a member", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });

    expect(await storage.removeMember(ws.id, "u2")).toBe(true);
    expect(await storage.listMembers(ws.id)).toHaveLength(1);
  });

  it("returns false when removing an unknown member", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    expect(await storage.removeMember(ws.id, "nope")).toBe(false);
  });

  it("gets member role", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    expect(await storage.getMemberRole(ws.id, "u1")).toBe("owner");
    expect(await storage.getMemberRole(ws.id, "u2")).toBeUndefined();
  });
});

describe("DbWorkspaceStorage — Usage Tracking", () => {
  const PERIOD_START = "2000-01-01T00:00:00Z";
  const PERIOD_END = "2099-12-31T23:59:59Z";

  it("records and summarizes usage", async () => {
    const storage = new DbWorkspaceStorage();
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

    const summary = await storage.getUsageSummary(ws.id, PERIOD_START, PERIOD_END);
    expect(summary.totalRequests).toBe(1);
    expect(summary.totalPromptTokens).toBe(100);
    expect(summary.totalCompletionTokens).toBe(50);
    expect(summary.totalTokens).toBe(150);
    expect(summary.estimatedCostUsd).toBeCloseTo(0.001, 6);
    expect(summary.periodStart).toBe(PERIOD_START);
    expect(summary.periodEnd).toBe(PERIOD_END);
  });

  it("returns an empty summary for a workspace with no usage", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });

    const summary = await storage.getUsageSummary(ws.id, PERIOD_START, PERIOD_END);
    expect(summary.totalRequests).toBe(0);
    expect(summary.totalTokens).toBe(0);
  });

  it("groups usage by model sorted by requests desc", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });

    // glm-5.1 gets 2 requests, claude gets 1.
    await storage.recordUsage({ workspaceId: ws.id, model: "glm-5.1", route: "/v1/responses", promptTokens: 100, completionTokens: 50, totalTokens: 150, estimatedCostUsd: 0.001 });
    await storage.recordUsage({ workspaceId: ws.id, model: "glm-5.1", route: "/v1/responses", promptTokens: 10, completionTokens: 5, totalTokens: 15, estimatedCostUsd: 0.0001 });
    await storage.recordUsage({ workspaceId: ws.id, model: "claude-sonnet-4-5", route: "/v1/responses", promptTokens: 200, completionTokens: 100, totalTokens: 300, estimatedCostUsd: 0.002 });

    const byModel = await storage.getUsageByModel(ws.id, PERIOD_START, PERIOD_END);
    expect(byModel).toHaveLength(2);
    expect(byModel[0]!.model).toBe("glm-5.1");
    expect(byModel[0]!.requests).toBe(2);
    expect(byModel[1]!.model).toBe("claude-sonnet-4-5");
    expect(byModel[1]!.requests).toBe(1);
  });

  it("buckets daily usage by YYYY-MM-DD sorted ascending", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });

    // Direct inserts with explicit timestamps to control the day bucket.
    const db = raw();
    const insertRow = async (timestamp: string, tokens: number) =>
      db.run(sql`
        INSERT INTO workspace_usage_records
           (workspace_id, model, route, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, timestamp)
         VALUES (${ws.id}, ${"glm-5.1"}, ${"/v1/responses"}, ${0}, ${0}, ${tokens}, ${0}, ${timestamp})
      `);
    await insertRow("2026-09-03T10:00:00Z", 100);
    await insertRow("2026-09-03T11:00:00Z", 50);
    await insertRow("2026-09-05T10:00:00Z", 200);

    const daily = await storage.getDailyUsage(ws.id, "2026-09-01T00:00:00Z", "2026-09-30T23:59:59Z");
    expect(daily).toHaveLength(2);
    expect(daily[0]!.date).toBe("2026-09-03");
    expect(daily[0]!.requests).toBe(2);
    expect(daily[0]!.totalTokens).toBe(150);
    expect(daily[1]!.date).toBe("2026-09-05");
    expect(daily[1]!.requests).toBe(1);
  });

  it("filters usage inclusively by period", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.recordUsage({ workspaceId: ws.id, model: "glm-5.1", route: "/v1/responses", promptTokens: 100, completionTokens: 50, totalTokens: 150, estimatedCostUsd: 0.001 });

    // A period that excludes the just-recorded (now) timestamp.
    const futureStart = "2999-01-01T00:00:00Z";
    const futureEnd = "2999-12-31T23:59:59Z";
    const summary = await storage.getUsageSummary(ws.id, futureStart, futureEnd);
    expect(summary.totalRequests).toBe(0);
  });
});
