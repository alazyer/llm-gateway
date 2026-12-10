/**
 * Workspace storage interface and in-memory implementation.
 * Follows the same pattern as CopilotProxyTokenStore.
 */

import { randomUUID, createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";

import { getRawSqlClient } from "../db/client.js";
import type { RawSqlClient } from "../db/raw-client.js";
import { runInTransaction } from "../db/transactions.js";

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
  createWorkspace(input: CreateWorkspaceInput): Promise<Workspace>;
  getWorkspace(id: string): Promise<Workspace | undefined>;
  listWorkspaces(options?: ListWorkspacesOptions): Promise<Workspace[]>;
  updateWorkspace(id: string, input: UpdateWorkspaceInput): Promise<Workspace | undefined>;
  deleteWorkspace(id: string): Promise<boolean>;

  // Model configuration
  getModelConfig(workspaceId: string): Promise<WorkspaceModelConfig | undefined>;
  setModelConfig(workspaceId: string, config: WorkspaceModelConfig): Promise<WorkspaceModelConfig>;

  // Auth tokens
  createToken(input: CreateTokenInput): Promise<{ token: string; record: WorkspaceToken }>;
  listTokens(workspaceId: string, options?: ListPageOptions): Promise<WorkspaceToken[]>;
  validateToken(token: string): Promise<WorkspaceToken | undefined>;
  revokeToken(workspaceId: string, tokenId: string): Promise<boolean>;

  // RBAC
  addMember(input: AddMemberInput): Promise<WorkspaceMember>;
  listMembers(workspaceId: string, options?: ListPageOptions): Promise<WorkspaceMember[]>;
  updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMember | undefined>;
  removeMember(workspaceId: string, userId: string): Promise<boolean>;
  getMemberRole(workspaceId: string, userId: string): Promise<WorkspaceRole | undefined>;

  // Usage
  recordUsage(record: Omit<UsageRecord, "timestamp">): Promise<void>;
  getUsageSummary(workspaceId: string, periodStart: string, periodEnd: string): Promise<UsageSummary>;
  getUsageByModel(workspaceId: string, periodStart: string, periodEnd: string): Promise<UsageByModel[]>;
  getDailyUsage(workspaceId: string, periodStart: string, periodEnd: string): Promise<DailyUsage[]>;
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

// Pagination-only subset shared by listTokens/listMembers. Mirrors the
// limit/offset fields of ListWorkspacesOptions so callers can reuse the same
// pagination shape; callers that pass no options get the full list.
export interface ListPageOptions {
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

function isoNow(): string {
  return new Date().toISOString();
}

// Build a dialect-safe LIMIT/OFFSET clause for raw SQL. SQLite requires LIMIT
// before OFFSET and rejects a bare OFFSET; PostgreSQL rejects negative LIMIT.
// When an offset is requested without an explicit limit, emit a very large
// LIMIT instead of `LIMIT NULL`: better-sqlite3 rejects `LIMIT NULL` ("datatype
// mismatch") in every form (bound param, raw keyword, inline literal), so the
// portable cross-dialect choice is a positive integer limit larger than any
// realistic result set (Number.MAX_SAFE_INTEGER, emitted raw to avoid param
// binding). Returns an empty fragment when no pagination is requested.
function buildPagingClause(options?: { limit?: number | undefined; offset?: number | undefined }): ReturnType<typeof sql> {
  const offset = options?.offset ?? 0;
  if (options?.limit !== undefined && offset > 0) {
    return sql`LIMIT ${options.limit} OFFSET ${offset}`;
  }
  if (options?.limit !== undefined) {
    return sql`LIMIT ${options.limit}`;
  }
  if (offset > 0) {
    return sql`LIMIT ${sql.raw(String(Number.MAX_SAFE_INTEGER))} OFFSET ${offset}`;
  }
  return sql``;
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

export const MAX_IN_MEMORY_USAGE_RECORDS = 10_000;

export class InMemoryWorkspaceStorage implements WorkspaceStorage {
  private readonly workspaces = new Map<string, Workspace>();
  private readonly modelConfigs = new Map<string, WorkspaceModelConfig>();
  private readonly tokens = new Map<string, WorkspaceToken>(); // tokenHash → record
  private readonly tokenById = new Map<string, WorkspaceToken>(); // id → record (for listing/revocation)
  private readonly members = new Map<string, WorkspaceMember>(); // "wsId:userId" → member
  private readonly usageRecords: UsageRecord[] = [];
  private readonly maxUsageRecords: number;

  public constructor(options?: { maxUsageRecords?: number }) {
    this.maxUsageRecords = options?.maxUsageRecords ?? MAX_IN_MEMORY_USAGE_RECORDS;
  }

  private purgeWorkspaceTokens(workspaceId: string): void {
    for (const [id, record] of this.tokenById.entries()) {
      if (record.workspaceId === workspaceId) {
        this.tokenById.delete(id);
        this.tokens.delete(record.tokenHash);
      }
    }
  }

  // ── Workspace CRUD ─────────────────────────────────────────────

  public async createWorkspace(input: CreateWorkspaceInput): Promise<Workspace> {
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
    await this.addMember({ workspaceId: id, userId: input.ownerId, role: "owner" });

    // Default model config: all models allowed, no aliases
    this.modelConfigs.set(id, { allowedModels: [], aliases: {} });

    return workspace;
  }

  public async getWorkspace(id: string): Promise<Workspace | undefined> {
    return this.workspaces.get(id);
  }

  public async listWorkspaces(options?: ListWorkspacesOptions): Promise<Workspace[]> {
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

  public async updateWorkspace(id: string, input: UpdateWorkspaceInput): Promise<Workspace | undefined> {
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
    if (updated.status === "deleted") {
      this.purgeWorkspaceTokens(id);
    }
    return updated;
  }

  public async deleteWorkspace(id: string): Promise<boolean> {
    const existing = this.workspaces.get(id);
    if (!existing) {
      return false;
    }

    // Soft delete and revoke all workspace tokens
    this.workspaces.set(id, {
      ...existing,
      status: "deleted",
      updatedAt: isoNow(),
    });
    this.purgeWorkspaceTokens(id);

    return true;
  }

  // ── Model Configuration ────────────────────────────────────────

  public async getModelConfig(workspaceId: string): Promise<WorkspaceModelConfig | undefined> {
    return this.modelConfigs.get(workspaceId);
  }

  public async setModelConfig(workspaceId: string, config: WorkspaceModelConfig): Promise<WorkspaceModelConfig> {
    this.modelConfigs.set(workspaceId, config);
    return config;
  }

  // ── Auth Tokens ────────────────────────────────────────────────

  public async createToken(input: CreateTokenInput): Promise<{ token: string; record: WorkspaceToken }> {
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

  public async listTokens(workspaceId: string, options?: ListPageOptions): Promise<WorkspaceToken[]> {
    const result: WorkspaceToken[] = [];
    for (const record of this.tokenById.values()) {
      if (record.workspaceId === workspaceId) {
        result.push(record);
      }
    }
    result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? result.length;
    return result.slice(offset, offset + limit);
  }

  public async validateToken(token: string): Promise<WorkspaceToken | undefined> {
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

  public async revokeToken(workspaceId: string, tokenId: string): Promise<boolean> {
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

  public async addMember(input: AddMemberInput): Promise<WorkspaceMember> {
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

  public async listMembers(workspaceId: string, options?: ListPageOptions): Promise<WorkspaceMember[]> {
    const result: WorkspaceMember[] = [];
    for (const member of this.members.values()) {
      if (member.workspaceId === workspaceId) {
        result.push(member);
      }
    }

    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? result.length;
    return result.slice(offset, offset + limit);
  }

  public async updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMember | undefined> {
    const key = this.memberKey(workspaceId, userId);
    const existing = this.members.get(key);
    if (!existing) {
      return undefined;
    }

    const updated: WorkspaceMember = { ...existing, role };
    this.members.set(key, updated);
    return updated;
  }

  public async removeMember(workspaceId: string, userId: string): Promise<boolean> {
    const key = this.memberKey(workspaceId, userId);
    return this.members.delete(key);
  }

  public async getMemberRole(workspaceId: string, userId: string): Promise<WorkspaceRole | undefined> {
    return this.members.get(this.memberKey(workspaceId, userId))?.role;
  }

  // ── Usage Tracking ─────────────────────────────────────────────

  public async recordUsage(record: Omit<UsageRecord, "timestamp">): Promise<void> {
    if (this.usageRecords.length >= this.maxUsageRecords) {
      this.usageRecords.splice(0, this.usageRecords.length - this.maxUsageRecords + 1);
    }
    this.usageRecords.push({ ...record, timestamp: isoNow() });
  }

  public async getUsageSummary(workspaceId: string, periodStart: string, periodEnd: string): Promise<UsageSummary> {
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

  public async getUsageByModel(workspaceId: string, periodStart: string, periodEnd: string): Promise<UsageByModel[]> {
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

  public async getDailyUsage(workspaceId: string, periodStart: string, periodEnd: string): Promise<DailyUsage[]> {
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
 * SQLite/PostgreSQL-backed `WorkspaceStorage` (via Drizzle). Persists
 * workspaces, model configs, tokens (as SHA-256 hashes only), members, and
 * usage records so that all workspace state survives gateway restarts and
 * token revocation is durable.
 *
 * The implementation is async to match the Drizzle data-access layer and the
 * `WorkspaceStorage` interface (PostgreSQL is natively async). All queries use
 * Drizzle's `sql` tagged template — values are bound parameters, never string-
 * interpolated. Multi-step mutations (`createWorkspace`) wrap their inserts in
 * `runInTransaction` so a partial failure rolls back.
 * `InMemoryWorkspaceStorage` is retained as the default backend; this class is
 * selected only when `config.workspace.storageBackend === "db"`.
 */
export class DbWorkspaceStorage implements WorkspaceStorage {
  // ── Row mappers (JSON columns are parsed back to their entity shapes) ──

  /** Parse a JSON column that Drizzle may already have deserialized. */
  private parseJson<T>(value: unknown): T {
    return (typeof value === "string" ? JSON.parse(value) : value) as T;
  }

  private mapWorkspace(row: WorkspaceRow): Workspace {
    return {
      id: row.id,
      name: row.name,
      displayName: row.display_name,
      ownerId: row.owner_id,
      status: row.status as Workspace["status"],
      tags: this.parseJson<Record<string, string>>(row.tags),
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
      scopes: this.parseJson<TokenScope[]>(row.scopes),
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
      allowedModels: this.parseJson<string[]>(row.allowed_models),
      aliases: this.parseJson<Record<string, string>>(row.aliases),
    };
  }

  /** Structural raw-SQL view of the shared Drizzle connection. */
  private raw(): RawSqlClient {
    return getRawSqlClient();
  }

  // ── Workspace CRUD ─────────────────────────────────────────────

  public async createWorkspace(input: CreateWorkspaceInput): Promise<Workspace> {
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
    await runInTransaction(async () => {
      const raw = this.raw();
      await raw.run(sql`
        INSERT INTO workspaces (id, name, display_name, owner_id, status, tags, created_at, updated_at)
        VALUES (${workspace.id}, ${workspace.name}, ${workspace.displayName}, ${workspace.ownerId}, ${workspace.status}, ${JSON.stringify(workspace.tags)}, ${workspace.createdAt}, ${workspace.updatedAt})
      `);

      await raw.run(sql`
        INSERT INTO workspace_members (workspace_id, user_id, role, added_at)
        VALUES (${workspace.id}, ${workspace.ownerId}, ${"owner"}, ${now})
      `);

      await raw.run(sql`
        INSERT INTO workspace_model_configs (workspace_id, allowed_models, aliases)
        VALUES (${workspace.id}, ${JSON.stringify([])}, ${JSON.stringify({})})
      `);
    });

    return workspace;
  }

  public async getWorkspace(id: string): Promise<Workspace | undefined> {
    const raw = this.raw();
    const row = await raw.get(sql`SELECT * FROM workspaces WHERE id = ${id}`) as
      | WorkspaceRow
      | undefined;
    return row ? this.mapWorkspace(row) : undefined;
  }

  public async listWorkspaces(options?: ListWorkspacesOptions): Promise<Workspace[]> {
    const raw = this.raw();
    const paging = buildPagingClause(options);

    const rows = (options?.status
      ? await raw.all(sql`SELECT * FROM workspaces WHERE status = ${options.status} ORDER BY created_at DESC ${paging}`)
      : await raw.all(sql`SELECT * FROM workspaces ORDER BY created_at DESC ${paging}`)) as unknown as WorkspaceRow[];

    return rows.map((r) => this.mapWorkspace(r));
  }

  public async updateWorkspace(id: string, input: UpdateWorkspaceInput): Promise<Workspace | undefined> {
    const raw = this.raw();
    const existing = await raw.get(sql`SELECT * FROM workspaces WHERE id = ${id}`) as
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

    await runInTransaction(async () => {
      const tx = this.raw();
      await tx.run(sql`
        UPDATE workspaces
        SET name = ${next.name}, display_name = ${next.displayName}, status = ${next.status}, tags = ${JSON.stringify(next.tags)}, updated_at = ${next.updatedAt}
        WHERE id = ${id}
      `);
      if (next.status === "deleted") {
        await tx.run(sql`DELETE FROM workspace_tokens WHERE workspace_id = ${id}`);
      }
    });

    return next;
  }

  public async deleteWorkspace(id: string): Promise<boolean> {
    const now = isoNow();
    return runInTransaction(async () => {
      const tx = this.raw();
      const deleted = await tx.all(sql`
        UPDATE workspaces SET status = ${"deleted"}, updated_at = ${now} WHERE id = ${id} RETURNING id
      `);
      if (deleted.length === 0) {
        return false;
      }
      await tx.run(sql`DELETE FROM workspace_tokens WHERE workspace_id = ${id}`);
      return true;
    });
  }

  // ── Model Configuration ────────────────────────────────────────

  public async getModelConfig(workspaceId: string): Promise<WorkspaceModelConfig | undefined> {
    const raw = this.raw();
    const row = await raw.get(
      sql`SELECT * FROM workspace_model_configs WHERE workspace_id = ${workspaceId}`,
    ) as WorkspaceModelConfigRow | undefined;
    return row ? this.mapModelConfig(row) : undefined;
  }

  public async setModelConfig(workspaceId: string, config: WorkspaceModelConfig): Promise<WorkspaceModelConfig> {
    const raw = this.raw();
    // Upsert: 1:1 row per workspace. `ON CONFLICT ... DO UPDATE` with
    // `excluded` is portable across SQLite and PostgreSQL.
    await raw.run(sql`
      INSERT INTO workspace_model_configs (workspace_id, allowed_models, aliases)
      VALUES (${workspaceId}, ${JSON.stringify(config.allowedModels)}, ${JSON.stringify(config.aliases)})
      ON CONFLICT(workspace_id) DO UPDATE SET
        allowed_models = excluded.allowed_models,
        aliases = excluded.aliases
    `);
    return config;
  }

  // ── Auth Tokens ────────────────────────────────────────────────

  public async createToken(input: CreateTokenInput): Promise<{ token: string; record: WorkspaceToken }> {
    const raw = this.raw();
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
    await raw.run(sql`
      INSERT INTO workspace_tokens
        (id, workspace_id, token_hash, name, scopes, expires_at, created_at, last_used_at)
      VALUES (${record.id}, ${record.workspaceId}, ${record.tokenHash}, ${record.name}, ${JSON.stringify(record.scopes)}, ${record.expiresAt}, ${record.createdAt}, ${record.lastUsedAt})
    `);

    return { token: tokenValue, record };
  }

  public async listTokens(workspaceId: string, options?: ListPageOptions): Promise<WorkspaceToken[]> {
    const raw = this.raw();
    const paging = buildPagingClause(options);
    const rows = await raw.all(
      sql`SELECT * FROM workspace_tokens WHERE workspace_id = ${workspaceId} ORDER BY created_at DESC ${paging}`,
    ) as unknown as WorkspaceTokenRow[];
    return rows.map((r) => this.mapToken(r));
  }

  public async validateToken(token: string): Promise<WorkspaceToken | undefined> {
    const raw = this.raw();
    const hash = hashToken(token);
    const row = await raw.get(
      sql`SELECT * FROM workspace_tokens WHERE token_hash = ${hash}`,
    ) as WorkspaceTokenRow | undefined;
    if (!row) {
      return undefined;
    }

    // Check expiration — delete the expired row (byte-identical to in-memory).
    if (row.expires_at && new Date(row.expires_at) < new Date()) {
      await raw.run(sql`DELETE FROM workspace_tokens WHERE id = ${row.id}`);
      return undefined;
    }

    // Check workspace is active.
    const workspace = await raw.get(
      sql`SELECT status FROM workspaces WHERE id = ${row.workspace_id}`,
    ) as { status: string } | undefined;
    if (!workspace || workspace.status !== "active") {
      return undefined;
    }

    // Update lastUsedAt and return the refreshed record.
    const now = isoNow();
    await raw.run(sql`UPDATE workspace_tokens SET last_used_at = ${now} WHERE id = ${row.id}`);
    return this.mapToken({ ...row, last_used_at: now });
  }

  public async revokeToken(workspaceId: string, tokenId: string): Promise<boolean> {
    const raw = this.raw();
    // Delete only if the row belongs to the given workspace.
    const deleted = await raw.all(sql`
      DELETE FROM workspace_tokens WHERE id = ${tokenId} AND workspace_id = ${workspaceId} RETURNING id
    `);
    return deleted.length > 0;
  }

  // ── RBAC ───────────────────────────────────────────────────────

  public async addMember(input: AddMemberInput): Promise<WorkspaceMember> {
    const raw = this.raw();
    const member: WorkspaceMember = {
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      addedAt: isoNow(),
    };

    // ON CONFLICT DO UPDATE mirrors the in-memory Map.set overwrite semantics.
    await raw.run(sql`
      INSERT INTO workspace_members (workspace_id, user_id, role, added_at)
      VALUES (${member.workspaceId}, ${member.userId}, ${member.role}, ${member.addedAt})
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET
        role = excluded.role,
        added_at = excluded.added_at
    `);

    return member;
  }

  public async listMembers(workspaceId: string, options?: ListPageOptions): Promise<WorkspaceMember[]> {
    const raw = this.raw();
    const paging = buildPagingClause(options);
    const rows = await raw.all(
      sql`SELECT * FROM workspace_members WHERE workspace_id = ${workspaceId} ${paging}`,
    ) as unknown as WorkspaceMemberRow[];
    return rows.map((r) => this.mapMember(r));
  }

  public async updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMember | undefined> {
    const raw = this.raw();
    const updated = await raw.all(sql`
      UPDATE workspace_members SET role = ${role} WHERE workspace_id = ${workspaceId} AND user_id = ${userId} RETURNING *
    `) as unknown as WorkspaceMemberRow[];
    if (updated.length === 0) {
      return undefined;
    }
    // Re-read via RETURNING preserves addedAt.
    return this.mapMember(updated[0]!);
  }

  public async removeMember(workspaceId: string, userId: string): Promise<boolean> {
    const raw = this.raw();
    const deleted = await raw.all(sql`
      DELETE FROM workspace_members WHERE workspace_id = ${workspaceId} AND user_id = ${userId} RETURNING workspace_id
    `);
    return deleted.length > 0;
  }

  public async getMemberRole(workspaceId: string, userId: string): Promise<WorkspaceRole | undefined> {
    const raw = this.raw();
    const row = await raw.get(
      sql`SELECT role FROM workspace_members WHERE workspace_id = ${workspaceId} AND user_id = ${userId}`,
    ) as { role: string } | undefined;
    return row ? (row.role as WorkspaceRole) : undefined;
  }

  // ── Usage Tracking ─────────────────────────────────────────────

  public async recordUsage(record: Omit<UsageRecord, "timestamp">): Promise<void> {
    const raw = this.raw();
    await raw.run(sql`
      INSERT INTO workspace_usage_records
        (workspace_id, model, route, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, timestamp)
      VALUES (${record.workspaceId}, ${record.model}, ${record.route}, ${record.promptTokens}, ${record.completionTokens}, ${record.totalTokens}, ${record.estimatedCostUsd}, ${isoNow()})
    `);
  }

  public async getUsageSummary(workspaceId: string, periodStart: string, periodEnd: string): Promise<UsageSummary> {
    const raw = this.raw();
    const row = await raw.get(sql`
      SELECT
        COUNT(*)                              AS total_requests,
        COALESCE(SUM(prompt_tokens), 0)       AS total_prompt_tokens,
        COALESCE(SUM(completion_tokens), 0)  AS total_completion_tokens,
        COALESCE(SUM(total_tokens), 0)       AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM workspace_usage_records
      WHERE workspace_id = ${workspaceId} AND timestamp >= ${periodStart} AND timestamp <= ${periodEnd}
    `) as {
      total_requests: number;
      total_prompt_tokens: number;
      total_completion_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number;
    };

    return {
      workspaceId,
      totalRequests: Number(row.total_requests),
      totalPromptTokens: Number(row.total_prompt_tokens),
      totalCompletionTokens: Number(row.total_completion_tokens),
      totalTokens: Number(row.total_tokens),
      estimatedCostUsd: Number(row.estimated_cost_usd),
      periodStart,
      periodEnd,
    };
  }

  public async getUsageByModel(workspaceId: string, periodStart: string, periodEnd: string): Promise<UsageByModel[]> {
    const raw = this.raw();
    const rows = await raw.all(sql`
      SELECT
        model,
        COUNT(*)                              AS requests,
        COALESCE(SUM(prompt_tokens), 0)       AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0)  AS completion_tokens,
        COALESCE(SUM(total_tokens), 0)       AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM workspace_usage_records
      WHERE workspace_id = ${workspaceId} AND timestamp >= ${periodStart} AND timestamp <= ${periodEnd}
      GROUP BY model
      ORDER BY requests DESC
    `) as Array<{
      model: string;
      requests: number | string;
      prompt_tokens: number | string;
      completion_tokens: number | string;
      total_tokens: number | string;
      estimated_cost_usd: number | string;
    }>;

    return rows.map((r) => ({
      model: r.model,
      requests: Number(r.requests),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      totalTokens: Number(r.total_tokens),
      estimatedCostUsd: Number(r.estimated_cost_usd),
    }));
  }

  public async getDailyUsage(workspaceId: string, periodStart: string, periodEnd: string): Promise<DailyUsage[]> {
    const raw = this.raw();
    const rows = await raw.all(sql`
      SELECT
        substr(timestamp, 1, 10)             AS date,
        COUNT(*)                              AS requests,
        COALESCE(SUM(prompt_tokens), 0)       AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0)  AS completion_tokens,
        COALESCE(SUM(total_tokens), 0)       AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM workspace_usage_records
      WHERE workspace_id = ${workspaceId} AND timestamp >= ${periodStart} AND timestamp <= ${periodEnd}
      GROUP BY date
      ORDER BY date ASC
    `) as Array<{
      date: string;
      requests: number | string;
      prompt_tokens: number | string;
      completion_tokens: number | string;
      total_tokens: number | string;
      estimated_cost_usd: number | string;
    }>;

    return rows.map((r) => ({
      date: r.date,
      requests: Number(r.requests),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      totalTokens: Number(r.total_tokens),
      estimatedCostUsd: Number(r.estimated_cost_usd),
    }));
  }
}
