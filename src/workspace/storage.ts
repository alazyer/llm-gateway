/**
 * Workspace storage interface and in-memory implementation.
 * Follows the same pattern as CopilotProxyTokenStore.
 */

import { randomUUID, createHash, randomFillSync } from "node:crypto";
import { Buffer } from "node:buffer";

import { getDatabase } from "../db/index.js";
import { runInTransaction } from "../db/ai-chat-repository.js";

import type {
  Workspace,
  WorkspaceModelConfig,
  WorkspaceToken,
  TokenScope,
  WorkspaceMember,
  WorkspaceRole,
  UsageRecord,
  UsageSummary,
  UsageByModel,
  DailyUsage,
} from "./entity.js";

// ── Storage Interface ──────────────────────────────────────────────

export interface WorkspaceStorage {
  // Workspace CRUD
  createWorkspace(input: CreateWorkspaceInput): Workspace;
  getWorkspace(id: string): Workspace | undefined;
  listWorkspaces(options?: ListWorkspacesOptions): Workspace[];
  updateWorkspace(id: string, input: UpdateWorkspaceInput): Workspace | undefined;
  deleteWorkspace(id: string): boolean;

  // Model configuration
  getModelConfig(workspaceId: string): WorkspaceModelConfig | undefined;
  setModelConfig(workspaceId: string, config: WorkspaceModelConfig): WorkspaceModelConfig;

  // Auth tokens
  createToken(input: CreateTokenInput): { token: string; record: WorkspaceToken };
  listTokens(workspaceId: string): WorkspaceToken[];
  validateToken(token: string): WorkspaceToken | undefined;
  revokeToken(workspaceId: string, tokenId: string): boolean;

  // RBAC
  addMember(input: AddMemberInput): WorkspaceMember;
  listMembers(workspaceId: string): WorkspaceMember[];
  updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): WorkspaceMember | undefined;
  removeMember(workspaceId: string, userId: string): boolean;
  getMemberRole(workspaceId: string, userId: string): WorkspaceRole | undefined;

  // Usage
  recordUsage(record: Omit<UsageRecord, "timestamp">): void;
  getUsageSummary(workspaceId: string, periodStart: string, periodEnd: string): UsageSummary;
  getUsageByModel(workspaceId: string, periodStart: string, periodEnd: string): UsageByModel[];
  getDailyUsage(workspaceId: string, periodStart: string, periodEnd: string): DailyUsage[];
}

// ── Input Types ────────────────────────────────────────────────────

export interface CreateWorkspaceInput {
  name: string;
  displayName: string;
  ownerId: string;
  tags?: Record<string, string> | undefined;
}

export interface UpdateWorkspaceInput {
  name?: string | undefined;
  displayName?: string | undefined;
  status?: Workspace["status"] | undefined;
  tags?: Record<string, string> | undefined;
}

export interface ListWorkspacesOptions {
  status?: Workspace["status"] | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface CreateTokenInput {
  workspaceId: string;
  name: string;
  scopes: TokenScope[];
  expiresAt?: string | null | undefined;
}

export interface AddMemberInput {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

// ── Helpers ────────────────────────────────────────────────────────

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function createTokenValue(): string {
  return `wks_${randomBytes(24).toString("base64url")}`;
}

function randomBytes(n: number): Buffer {
  const buf = Buffer.alloc(n);
  // Use Node.js crypto.randomFillSync for synchronous random bytes
  randomFillSync(buf);
  return buf;
}

function isoNow(): string {
  return new Date().toISOString();
}

// ── DB Row Types ───────────────────────────────────────────────────

interface WorkspaceRow {
  id: string;
  name: string;
  display_name: string;
  owner_id: string;
  status: string;
  tags: string;
  created_at: string;
  updated_at: string;
}

interface WorkspaceModelConfigRow {
  workspace_id: string;
  allowed_models: string;
  aliases: string;
}

interface WorkspaceTokenRow {
  id: string;
  workspace_id: string;
  token_hash: string;
  name: string;
  scopes: string;
  expires_at: string | null;
  created_at: string;
  last_used_at: string | null;
}

interface WorkspaceMemberRow {
  workspace_id: string;
  user_id: string;
  role: string;
  added_at: string;
}

// ── In-Memory Implementation ───────────────────────────────────────

export class InMemoryWorkspaceStorage implements WorkspaceStorage {
  private readonly workspaces = new Map<string, Workspace>();
  private readonly modelConfigs = new Map<string, WorkspaceModelConfig>();
  private readonly tokens = new Map<string, WorkspaceToken>(); // tokenHash → record
  private readonly tokenById = new Map<string, WorkspaceToken>(); // id → record (for listing/revocation)
  private readonly members = new Map<string, WorkspaceMember>(); // "wsId:userId" → member
  private readonly usageRecords: UsageRecord[] = [];

  // ── Workspace CRUD ─────────────────────────────────────────────

  public createWorkspace(input: CreateWorkspaceInput): Workspace {
    const id = randomUUID();
    const now = isoNow();
    const workspace: Workspace = {
      id,
      name: input.name,
      displayName: input.displayName,
      ownerId: input.ownerId,
      status: "active",
      tags: input.tags ?? {},
      createdAt: now,
      updatedAt: now,
    };

    this.workspaces.set(id, workspace);

    // Owner is automatically a member with owner role
    this.addMember({ workspaceId: id, userId: input.ownerId, role: "owner" });

    // Default model config: all models allowed, no aliases
    this.modelConfigs.set(id, { allowedModels: [], aliases: {} });

    return workspace;
  }

  public getWorkspace(id: string): Workspace | undefined {
    return this.workspaces.get(id);
  }

  public listWorkspaces(options?: ListWorkspacesOptions): Workspace[] {
    let results = [...this.workspaces.values()];

    if (options?.status) {
      results = results.filter((ws) => ws.status === options.status);
    }

    // Sort by creation date descending
    results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? results.length;
    return results.slice(offset, offset + limit);
  }

  public updateWorkspace(id: string, input: UpdateWorkspaceInput): Workspace | undefined {
    const existing = this.workspaces.get(id);
    if (!existing) {
      return undefined;
    }

    const updated: Workspace = {
      ...existing,
      ...(input.name !== undefined && { name: input.name }),
      ...(input.displayName !== undefined && { displayName: input.displayName }),
      ...(input.status !== undefined && { status: input.status }),
      ...(input.tags !== undefined && { tags: input.tags }),
      updatedAt: isoNow(),
    };

    this.workspaces.set(id, updated);
    return updated;
  }

  public deleteWorkspace(id: string): boolean {
    const existing = this.workspaces.get(id);
    if (!existing) {
      return false;
    }

    // Soft delete
    this.workspaces.set(id, {
      ...existing,
      status: "deleted",
      updatedAt: isoNow(),
    });

    return true;
  }

  // ── Model Configuration ────────────────────────────────────────

  public getModelConfig(workspaceId: string): WorkspaceModelConfig | undefined {
    return this.modelConfigs.get(workspaceId);
  }

  public setModelConfig(workspaceId: string, config: WorkspaceModelConfig): WorkspaceModelConfig {
    this.modelConfigs.set(workspaceId, config);
    return config;
  }

  // ── Auth Tokens ────────────────────────────────────────────────

  public createToken(input: CreateTokenInput): { token: string; record: WorkspaceToken } {
    const tokenValue = createTokenValue();
    const id = randomUUID();
    const now = isoNow();
    const record: WorkspaceToken = {
      id,
      workspaceId: input.workspaceId,
      tokenHash: hashToken(tokenValue),
      name: input.name,
      scopes: input.scopes,
      expiresAt: input.expiresAt ?? null,
      createdAt: now,
      lastUsedAt: null,
    };

    this.tokens.set(record.tokenHash, record);
    this.tokenById.set(id, record);

    return { token: tokenValue, record };
  }

  public listTokens(workspaceId: string): WorkspaceToken[] {
    const result: WorkspaceToken[] = [];
    for (const record of this.tokenById.values()) {
      if (record.workspaceId === workspaceId) {
        result.push(record);
      }
    }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public validateToken(token: string): WorkspaceToken | undefined {
    const hash = hashToken(token);
    const record = this.tokens.get(hash);
    if (!record) {
      return undefined;
    }

    // Check expiration
    if (record.expiresAt && new Date(record.expiresAt) < new Date()) {
      this.tokens.delete(hash);
      this.tokenById.delete(record.id);
      return undefined;
    }

    // Check workspace is active
    const workspace = this.workspaces.get(record.workspaceId);
    if (!workspace || workspace.status !== "active") {
      return undefined;
    }

    // Update lastUsedAt
    const updated: WorkspaceToken = { ...record, lastUsedAt: isoNow() };
    this.tokens.set(hash, updated);
    this.tokenById.set(record.id, updated);

    return updated;
  }

  public revokeToken(workspaceId: string, tokenId: string): boolean {
    const record = this.tokenById.get(tokenId);
    if (!record || record.workspaceId !== workspaceId) {
      return false;
    }

    this.tokens.delete(record.tokenHash);
    this.tokenById.delete(tokenId);
    return true;
  }

  // ── RBAC ───────────────────────────────────────────────────────

  private memberKey(workspaceId: string, userId: string): string {
    return `${workspaceId}:${userId}`;
  }

  public addMember(input: AddMemberInput): WorkspaceMember {
    const key = this.memberKey(input.workspaceId, input.userId);
    const member: WorkspaceMember = {
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      addedAt: isoNow(),
    };

    this.members.set(key, member);
    return member;
  }

  public listMembers(workspaceId: string): WorkspaceMember[] {
    const result: WorkspaceMember[] = [];
    for (const member of this.members.values()) {
      if (member.workspaceId === workspaceId) {
        result.push(member);
      }
    }
    return result;
  }

  public updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): WorkspaceMember | undefined {
    const key = this.memberKey(workspaceId, userId);
    const existing = this.members.get(key);
    if (!existing) {
      return undefined;
    }

    const updated: WorkspaceMember = { ...existing, role };
    this.members.set(key, updated);
    return updated;
  }

  public removeMember(workspaceId: string, userId: string): boolean {
    const key = this.memberKey(workspaceId, userId);
    return this.members.delete(key);
  }

  public getMemberRole(workspaceId: string, userId: string): WorkspaceRole | undefined {
    return this.members.get(this.memberKey(workspaceId, userId))?.role;
  }

  // ── Usage Tracking ─────────────────────────────────────────────

  public recordUsage(record: Omit<UsageRecord, "timestamp">): void {
    this.usageRecords.push({ ...record, timestamp: isoNow() });
  }

  public getUsageSummary(workspaceId: string, periodStart: string, periodEnd: string): UsageSummary {
    const records = this.filterRecords(workspaceId, periodStart, periodEnd);
    return {
      workspaceId,
      totalRequests: records.length,
      totalPromptTokens: records.reduce((sum, r) => sum + r.promptTokens, 0),
      totalCompletionTokens: records.reduce((sum, r) => sum + r.completionTokens, 0),
      totalTokens: records.reduce((sum, r) => sum + r.totalTokens, 0),
      estimatedCostUsd: records.reduce((sum, r) => sum + r.estimatedCostUsd, 0),
      periodStart,
      periodEnd,
    };
  }

  public getUsageByModel(workspaceId: string, periodStart: string, periodEnd: string): UsageByModel[] {
    const records = this.filterRecords(workspaceId, periodStart, periodEnd);
    const byModel = new Map<string, UsageByModel>();

    for (const r of records) {
      const existing = byModel.get(r.model) ?? {
        model: r.model,
        requests: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
      };
      existing.requests += 1;
      existing.promptTokens += r.promptTokens;
      existing.completionTokens += r.completionTokens;
      existing.totalTokens += r.totalTokens;
      existing.estimatedCostUsd += r.estimatedCostUsd;
      byModel.set(r.model, existing);
    }

    return [...byModel.values()].sort((a, b) => b.requests - a.requests);
  }

  public getDailyUsage(workspaceId: string, periodStart: string, periodEnd: string): DailyUsage[] {
    const records = this.filterRecords(workspaceId, periodStart, periodEnd);
    const byDay = new Map<string, DailyUsage>();

    for (const r of records) {
      const date = r.timestamp.slice(0, 10); // YYYY-MM-DD
      const existing = byDay.get(date) ?? {
        date,
        requests: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
      };
      existing.requests += 1;
      existing.promptTokens += r.promptTokens;
      existing.completionTokens += r.completionTokens;
      existing.totalTokens += r.totalTokens;
      existing.estimatedCostUsd += r.estimatedCostUsd;
      byDay.set(date, existing);
    }

    return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  private filterRecords(workspaceId: string, periodStart: string, periodEnd: string): UsageRecord[] {
    return this.usageRecords.filter(
      (r) =>
        r.workspaceId === workspaceId &&
        r.timestamp >= periodStart &&
        r.timestamp <= periodEnd,
    );
  }
}

// ── DB-backed Implementation ───────────────────────────────────────

/**
 * SQLite-backed `WorkspaceStorage`. Persists workspaces, model configs,
 * tokens (as SHA-256 hashes only), members, and usage records so that all
 * workspace state survives gateway restarts and token revocation is durable.
 *
 * The implementation is synchronous to match `node:sqlite`'s `DatabaseSync`
 * and the `WorkspaceStorage` interface. All queries use bound parameters — no
 * string interpolation of values into SQL. Multi-step mutations
 * (`createWorkspace`) wrap their inserts in `runInTransaction` so a partial
 * failure rolls back. `InMemoryWorkspaceStorage` is retained as the default
 * backend; this class is selected only when
 * `config.workspace.storageBackend === "db"`.
 */
export class DbWorkspaceStorage implements WorkspaceStorage {
  // ── Row mappers (JSON columns are parsed back to their entity shapes) ──

  private mapWorkspace(row: WorkspaceRow): Workspace {
    return {
      id: row.id,
      name: row.name,
      displayName: row.display_name,
      ownerId: row.owner_id,
      status: row.status as Workspace["status"],
      tags: JSON.parse(row.tags) as Record<string, string>,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapToken(row: WorkspaceTokenRow): WorkspaceToken {
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      tokenHash: row.token_hash,
      name: row.name,
      scopes: JSON.parse(row.scopes) as TokenScope[],
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    };
  }

  private mapMember(row: WorkspaceMemberRow): WorkspaceMember {
    return {
      workspaceId: row.workspace_id,
      userId: row.user_id,
      role: row.role as WorkspaceRole,
      addedAt: row.added_at,
    };
  }

  private mapModelConfig(row: WorkspaceModelConfigRow): WorkspaceModelConfig {
    return {
      allowedModels: JSON.parse(row.allowed_models) as string[],
      aliases: JSON.parse(row.aliases) as Record<string, string>,
    };
  }

  // ── Workspace CRUD ─────────────────────────────────────────────

  public createWorkspace(input: CreateWorkspaceInput): Workspace {
    const id = randomUUID();
    const now = isoNow();
    const workspace: Workspace = {
      id,
      name: input.name,
      displayName: input.displayName,
      ownerId: input.ownerId,
      status: "active",
      tags: input.tags ?? {},
      createdAt: now,
      updatedAt: now,
    };

    // Atomic: workspace row + owner member (role "owner") + default model config.
    // If any of the three inserts fails, none persist.
    runInTransaction((db) => {
      db.prepare(
        `INSERT INTO workspaces (id, name, display_name, owner_id, status, tags, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        workspace.id,
        workspace.name,
        workspace.displayName,
        workspace.ownerId,
        workspace.status,
        JSON.stringify(workspace.tags),
        workspace.createdAt,
        workspace.updatedAt,
      );

      db.prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, added_at)
         VALUES (?, ?, ?, ?)`,
      ).run(workspace.id, workspace.ownerId, "owner", now);

      db.prepare(
        `INSERT INTO workspace_model_configs (workspace_id, allowed_models, aliases)
         VALUES (?, ?, ?)`,
      ).run(workspace.id, JSON.stringify([]), JSON.stringify({}));
    });

    return workspace;
  }

  public getWorkspace(id: string): Workspace | undefined {
    const db = getDatabase();
    const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as
      | WorkspaceRow
      | undefined;
    return row ? this.mapWorkspace(row) : undefined;
  }

  public listWorkspaces(options?: ListWorkspacesOptions): Workspace[] {
    const db = getDatabase();
    const offset = options?.offset ?? 0;
    // No limit means "all matching" — use -1 as an unbounded LIMIT in SQLite.
    const limit = options?.limit ?? -1;

    const sql = options?.status
      ? "SELECT * FROM workspaces WHERE status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?"
      : "SELECT * FROM workspaces ORDER BY created_at DESC LIMIT ? OFFSET ?";

    const rows = (options?.status
      ? db.prepare(sql).all(options.status, limit, offset)
      : db.prepare(sql).all(limit, offset)) as unknown as WorkspaceRow[];

    return rows.map((r) => this.mapWorkspace(r));
  }

  public updateWorkspace(id: string, input: UpdateWorkspaceInput): Workspace | undefined {
    const db = getDatabase();
    const existing = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as
      | WorkspaceRow
      | undefined;
    if (!existing) {
      return undefined;
    }

    const next: Workspace = {
      ...this.mapWorkspace(existing),
      ...(input.name !== undefined && { name: input.name }),
      ...(input.displayName !== undefined && { displayName: input.displayName }),
      ...(input.status !== undefined && { status: input.status }),
      ...(input.tags !== undefined && { tags: input.tags }),
      updatedAt: isoNow(),
    };

    db.prepare(
      `UPDATE workspaces
       SET name = ?, display_name = ?, status = ?, tags = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      next.name,
      next.displayName,
      next.status,
      JSON.stringify(next.tags),
      next.updatedAt,
      id,
    );

    return next;
  }

  public deleteWorkspace(id: string): boolean {
    const db = getDatabase();
    const now = isoNow();
    const result = db
      .prepare("UPDATE workspaces SET status = ?, updated_at = ? WHERE id = ?")
      .run("deleted", now, id);
    return Number(result.changes) > 0;
  }

  // ── Model Configuration ────────────────────────────────────────

  public getModelConfig(workspaceId: string): WorkspaceModelConfig | undefined {
    const db = getDatabase();
    const row = db
      .prepare("SELECT * FROM workspace_model_configs WHERE workspace_id = ?")
      .get(workspaceId) as WorkspaceModelConfigRow | undefined;
    return row ? this.mapModelConfig(row) : undefined;
  }

  public setModelConfig(workspaceId: string, config: WorkspaceModelConfig): WorkspaceModelConfig {
    const db = getDatabase();
    // Upsert: 1:1 row per workspace.
    db.prepare(
      `INSERT INTO workspace_model_configs (workspace_id, allowed_models, aliases)
       VALUES (?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         allowed_models = excluded.allowed_models,
         aliases = excluded.aliases`,
    ).run(
      workspaceId,
      JSON.stringify(config.allowedModels),
      JSON.stringify(config.aliases),
    );
    return config;
  }

  // ── Auth Tokens ────────────────────────────────────────────────

  public createToken(input: CreateTokenInput): { token: string; record: WorkspaceToken } {
    const db = getDatabase();
    const tokenValue = createTokenValue();
    const id = randomUUID();
    const now = isoNow();
    const record: WorkspaceToken = {
      id,
      workspaceId: input.workspaceId,
      tokenHash: hashToken(tokenValue),
      name: input.name,
      scopes: input.scopes,
      expiresAt: input.expiresAt ?? null,
      createdAt: now,
      lastUsedAt: null,
    };

    // Single-row insert; the raw token is never stored — only its hash.
    db.prepare(
      `INSERT INTO workspace_tokens
         (id, workspace_id, token_hash, name, scopes, expires_at, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.workspaceId,
      record.tokenHash,
      record.name,
      JSON.stringify(record.scopes),
      record.expiresAt,
      record.createdAt,
      record.lastUsedAt,
    );

    return { token: tokenValue, record };
  }

  public listTokens(workspaceId: string): WorkspaceToken[] {
    const db = getDatabase();
    const rows = db
      .prepare(
        "SELECT * FROM workspace_tokens WHERE workspace_id = ? ORDER BY created_at DESC",
      )
      .all(workspaceId) as unknown as WorkspaceTokenRow[];
    return rows.map((r) => this.mapToken(r));
  }

  public validateToken(token: string): WorkspaceToken | undefined {
    const db = getDatabase();
    const hash = hashToken(token);
    const row = db
      .prepare("SELECT * FROM workspace_tokens WHERE token_hash = ?")
      .get(hash) as WorkspaceTokenRow | undefined;
    if (!row) {
      return undefined;
    }

    // Check expiration — delete the expired row (byte-identical to in-memory).
    if (row.expires_at && new Date(row.expires_at) < new Date()) {
      db.prepare("DELETE FROM workspace_tokens WHERE id = ?").run(row.id);
      return undefined;
    }

    // Check workspace is active.
    const workspace = db
      .prepare("SELECT status FROM workspaces WHERE id = ?")
      .get(row.workspace_id) as { status: string } | undefined;
    if (!workspace || workspace.status !== "active") {
      return undefined;
    }

    // Update lastUsedAt and return the refreshed record.
    const now = isoNow();
    db.prepare("UPDATE workspace_tokens SET last_used_at = ? WHERE id = ?").run(now, row.id);
    return this.mapToken({ ...row, last_used_at: now });
  }

  public revokeToken(workspaceId: string, tokenId: string): boolean {
    const db = getDatabase();
    // Delete only if the row belongs to the given workspace.
    const result = db
      .prepare("DELETE FROM workspace_tokens WHERE id = ? AND workspace_id = ?")
      .run(tokenId, workspaceId);
    return Number(result.changes) > 0;
  }

  // ── RBAC ───────────────────────────────────────────────────────

  public addMember(input: AddMemberInput): WorkspaceMember {
    const db = getDatabase();
    const member: WorkspaceMember = {
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      addedAt: isoNow(),
    };

    // ON CONFLICT DO UPDATE mirrors the in-memory Map.set overwrite semantics.
    db.prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role, added_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, user_id) DO UPDATE SET
         role = excluded.role,
         added_at = excluded.added_at`,
    ).run(member.workspaceId, member.userId, member.role, member.addedAt);

    return member;
  }

  public listMembers(workspaceId: string): WorkspaceMember[] {
    const db = getDatabase();
    const rows = db
      .prepare("SELECT * FROM workspace_members WHERE workspace_id = ?")
      .all(workspaceId) as unknown as WorkspaceMemberRow[];
    return rows.map((r) => this.mapMember(r));
  }

  public updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): WorkspaceMember | undefined {
    const db = getDatabase();
    const result = db
      .prepare(
        "UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND user_id = ?",
      )
      .run(role, workspaceId, userId);
    if (Number(result.changes) === 0) {
      return undefined;
    }
    // Re-read to preserve addedAt.
    const row = db
      .prepare(
        "SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?",
      )
      .get(workspaceId, userId) as WorkspaceMemberRow | undefined;
    return row ? this.mapMember(row) : undefined;
  }

  public removeMember(workspaceId: string, userId: string): boolean {
    const db = getDatabase();
    const result = db
      .prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?")
      .run(workspaceId, userId);
    return Number(result.changes) > 0;
  }

  public getMemberRole(workspaceId: string, userId: string): WorkspaceRole | undefined {
    const db = getDatabase();
    const row = db
      .prepare(
        "SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?",
      )
      .get(workspaceId, userId) as { role: string } | undefined;
    return row ? (row.role as WorkspaceRole) : undefined;
  }

  // ── Usage Tracking ─────────────────────────────────────────────

  public recordUsage(record: Omit<UsageRecord, "timestamp">): void {
    const db = getDatabase();
    db.prepare(
      `INSERT INTO workspace_usage_records
         (workspace_id, model, route, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.workspaceId,
      record.model,
      record.route,
      record.promptTokens,
      record.completionTokens,
      record.totalTokens,
      record.estimatedCostUsd,
      isoNow(),
    );
  }

  public getUsageSummary(workspaceId: string, periodStart: string, periodEnd: string): UsageSummary {
    const db = getDatabase();
    const row = db
      .prepare(
        `SELECT
           COUNT(*)                              AS total_requests,
           COALESCE(SUM(prompt_tokens), 0)       AS total_prompt_tokens,
           COALESCE(SUM(completion_tokens), 0)  AS total_completion_tokens,
           COALESCE(SUM(total_tokens), 0)       AS total_tokens,
           COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
         FROM workspace_usage_records
         WHERE workspace_id = ? AND timestamp >= ? AND timestamp <= ?`,
      )
      .get(workspaceId, periodStart, periodEnd) as {
      total_requests: number;
      total_prompt_tokens: number;
      total_completion_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number;
    };

    return {
      workspaceId,
      totalRequests: row.total_requests,
      totalPromptTokens: row.total_prompt_tokens,
      totalCompletionTokens: row.total_completion_tokens,
      totalTokens: row.total_tokens,
      estimatedCostUsd: row.estimated_cost_usd,
      periodStart,
      periodEnd,
    };
  }

  public getUsageByModel(workspaceId: string, periodStart: string, periodEnd: string): UsageByModel[] {
    const db = getDatabase();
    const rows = db
      .prepare(
        `SELECT
           model,
           COUNT(*)                              AS requests,
           COALESCE(SUM(prompt_tokens), 0)       AS prompt_tokens,
           COALESCE(SUM(completion_tokens), 0)  AS completion_tokens,
           COALESCE(SUM(total_tokens), 0)       AS total_tokens,
           COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
         FROM workspace_usage_records
         WHERE workspace_id = ? AND timestamp >= ? AND timestamp <= ?
         GROUP BY model
         ORDER BY requests DESC`,
      )
      .all(workspaceId, periodStart, periodEnd) as Array<{
      model: string;
      requests: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number;
    }>;

    return rows.map((r) => ({
      model: r.model,
      requests: r.requests,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      totalTokens: r.total_tokens,
      estimatedCostUsd: r.estimated_cost_usd,
    }));
  }

  public getDailyUsage(workspaceId: string, periodStart: string, periodEnd: string): DailyUsage[] {
    const db = getDatabase();
    const rows = db
      .prepare(
        `SELECT
           substr(timestamp, 1, 10)             AS date,
           COUNT(*)                              AS requests,
           COALESCE(SUM(prompt_tokens), 0)       AS prompt_tokens,
           COALESCE(SUM(completion_tokens), 0)  AS completion_tokens,
           COALESCE(SUM(total_tokens), 0)       AS total_tokens,
           COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
         FROM workspace_usage_records
         WHERE workspace_id = ? AND timestamp >= ? AND timestamp <= ?
         GROUP BY date
         ORDER BY date ASC`,
      )
      .all(workspaceId, periodStart, periodEnd) as Array<{
      date: string;
      requests: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number;
    }>;

    return rows.map((r) => ({
      date: r.date,
      requests: r.requests,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      totalTokens: r.total_tokens,
      estimatedCostUsd: r.estimated_cost_usd,
    }));
  }
}
