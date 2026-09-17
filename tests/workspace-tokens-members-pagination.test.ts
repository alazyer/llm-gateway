import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, openDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import { DbWorkspaceStorage, InMemoryWorkspaceStorage } from "../src/workspace/storage.js";

let tempDir = "";

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(
    tmpdir(),
    `llm-gateway-pagination-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

// Tokens/members are timestamped at millisecond resolution (isoNow). To assert a
// stable creation order across page boundaries, nudge the clock between inserts
// so no two records share a createdAt value.
function tick(ms = 2): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("InMemoryWorkspaceStorage — listTokens pagination", () => {
  it("returns all tokens when no options are given (backward compat)", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.createToken({ workspaceId: ws.id, name: "t1", scopes: ["read"] });
    await storage.createToken({ workspaceId: ws.id, name: "t2", scopes: ["write"] });
    await storage.createToken({ workspaceId: ws.id, name: "t3", scopes: ["admin"] });

    const tokens = await storage.listTokens(ws.id);
    expect(tokens).toHaveLength(3);
  });

  it("applies limit and offset, sorted by createdAt desc", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.createToken({ workspaceId: ws.id, name: "t1", scopes: ["read"] });
    await tick();
    await storage.createToken({ workspaceId: ws.id, name: "t2", scopes: ["write"] });
    await tick();
    const t3 = await storage.createToken({ workspaceId: ws.id, name: "t3", scopes: ["admin"] });

    const firstPage = await storage.listTokens(ws.id, { limit: 2, offset: 0 });
    expect(firstPage).toHaveLength(2);
    // Most recent first.
    expect(firstPage.map((t) => t.name)).toEqual(["t3", "t2"]);

    const secondPage = await storage.listTokens(ws.id, { limit: 2, offset: 2 });
    expect(secondPage).toHaveLength(1);
    expect(secondPage.map((t) => t.name)).toEqual(["t1"]);
  });

  it("offset without limit skips ahead (limit NULL)", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.createToken({ workspaceId: ws.id, name: "t1", scopes: ["read"] });
    await tick();
    await storage.createToken({ workspaceId: ws.id, name: "t2", scopes: ["write"] });
    await tick();
    await storage.createToken({ workspaceId: ws.id, name: "t3", scopes: ["admin"] });

    const rest = await storage.listTokens(ws.id, { offset: 1 });
    expect(rest).toHaveLength(2);
    // offset 1 skips the newest (t3); remaining are newest-first.
    expect(rest.map((t) => t.name)).toEqual(["t2", "t1"]);
  });
});

describe("InMemoryWorkspaceStorage — listMembers pagination", () => {
  it("returns all members when no options are given (backward compat)", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });
    await storage.addMember({ workspaceId: ws.id, userId: "u3", role: "member" });

    const members = await storage.listMembers(ws.id);
    expect(members).toHaveLength(3); // owner + 2 added
  });

  it("applies limit and offset", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });
    await storage.addMember({ workspaceId: ws.id, userId: "u3", role: "member" });
    await storage.addMember({ workspaceId: ws.id, userId: "u4", role: "member" });

    const firstPage = await storage.listMembers(ws.id, { limit: 2, offset: 0 });
    expect(firstPage).toHaveLength(2);

    const secondPage = await storage.listMembers(ws.id, { limit: 2, offset: 2 });
    expect(secondPage).toHaveLength(2);
  });

  it("offset without limit skips ahead (limit NULL)", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });
    await storage.addMember({ workspaceId: ws.id, userId: "u3", role: "member" });

    const members = await storage.listMembers(ws.id, { offset: 1 });
    expect(members).toHaveLength(2); // owner + 2 added, skipping 1
  });
});

describe("DbWorkspaceStorage — listTokens pagination", () => {
  it("returns all tokens when no options are given (backward compat)", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.createToken({ workspaceId: ws.id, name: "t1", scopes: ["read"] });
    await storage.createToken({ workspaceId: ws.id, name: "t2", scopes: ["write"] });

    const tokens = await storage.listTokens(ws.id);
    expect(tokens).toHaveLength(2);
  });

  it("applies limit and offset, sorted by createdAt desc", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.createToken({ workspaceId: ws.id, name: "t1", scopes: ["read"] });
    await tick();
    await storage.createToken({ workspaceId: ws.id, name: "t2", scopes: ["write"] });
    await tick();
    const t3 = await storage.createToken({ workspaceId: ws.id, name: "t3", scopes: ["admin"] });

    const firstPage = await storage.listTokens(ws.id, { limit: 1, offset: 0 });
    expect(firstPage).toHaveLength(1);
    expect(firstPage[0]!.id).toBe(t3.record.id);

    const secondPage = await storage.listTokens(ws.id, { limit: 1, offset: 1 });
    expect(secondPage).toHaveLength(1);
    expect(secondPage[0]!.name).toBe("t2");

    const thirdPage = await storage.listTokens(ws.id, { limit: 1, offset: 2 });
    expect(thirdPage).toHaveLength(1);
    expect(thirdPage[0]!.name).toBe("t1");
  });

  it("offset without limit skips ahead (limit NULL)", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.createToken({ workspaceId: ws.id, name: "t1", scopes: ["read"] });
    await tick();
    await storage.createToken({ workspaceId: ws.id, name: "t2", scopes: ["write"] });
    await tick();
    await storage.createToken({ workspaceId: ws.id, name: "t3", scopes: ["admin"] });

    const rest = await storage.listTokens(ws.id, { offset: 1 });
    expect(rest).toHaveLength(2);
  });
});

describe("DbWorkspaceStorage — listMembers pagination", () => {
  it("returns all members when no options are given (backward compat)", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });
    await storage.addMember({ workspaceId: ws.id, userId: "u3", role: "member" });

    const members = await storage.listMembers(ws.id);
    expect(members).toHaveLength(3); // owner + 2 added
  });

  it("applies limit and offset", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });
    await storage.addMember({ workspaceId: ws.id, userId: "u3", role: "member" });
    await storage.addMember({ workspaceId: ws.id, userId: "u4", role: "member" });

    const firstPage = await storage.listMembers(ws.id, { limit: 2, offset: 0 });
    expect(firstPage).toHaveLength(2);

    const secondPage = await storage.listMembers(ws.id, { limit: 2, offset: 2 });
    expect(secondPage).toHaveLength(2);
  });

  it("offset without limit skips ahead (limit NULL)", async () => {
    const storage = new DbWorkspaceStorage();
    const ws = await storage.createWorkspace({ name: "ws1", displayName: "WS1", ownerId: "u1" });
    await storage.addMember({ workspaceId: ws.id, userId: "u2", role: "member" });
    await storage.addMember({ workspaceId: ws.id, userId: "u3", role: "member" });

    const rest = await storage.listMembers(ws.id, { offset: 1 });
    expect(rest).toHaveLength(2); // owner + 2 added, skipping 1
  });
});
