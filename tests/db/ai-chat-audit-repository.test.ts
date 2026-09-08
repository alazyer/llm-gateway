/**
 * Unit tests for the AI Chat audit event repository
 * (`src/db/ai-chat-audit-repository.ts`).
 *
 * Coverage bar: insert a complete row + read back via raw SQL (no retrieval
 * function exists — Decision D6); NULL/0 coercion behavior; multiple rows per
 * session in descending timestamp order; table-absent → throws (no silent drop).
 * Setup: temp dir + openDatabase + runMigrations(allMigrations). Convention
 * source: `tests/db-repository.test.ts`.
 */
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { sql } from "drizzle-orm";

import { closeDatabase, getDatabase, openDatabase } from "../../src/db/index.js";
import { runMigrations } from "../../src/db/migrations/index.js";
import { allMigrations } from "../../src/db/migrations/all.js";
import {
  insertAiChatAuditEvent,
  type AiChatAuditEventRow,
} from "../../src/db/ai-chat-audit-repository.js";

let tempDir: string;

function makeRow(overrides: Partial<AiChatAuditEventRow> & { id: string }): AiChatAuditEventRow {
  return {
    actor: overrides.actor ?? "user-1",
    action: overrides.action ?? "send_message",
    request_id: overrides.request_id ?? "req-1",
    session_id: overrides.session_id ?? "sess-1",
    outcome: overrides.outcome ?? "success",
    timestamp: overrides.timestamp ?? 1_700_000_000,
    retry_count: overrides.retry_count ?? 0,
    error_class: overrides.error_class ?? "None",
    prompt_redacted: overrides.prompt_redacted ?? 1,
    response_redacted: overrides.response_redacted ?? 1,
    ...overrides,
  };
}

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(tmpdir(), `llm-gateway-audit-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(db, allMigrations);
});

afterEach(async () => {
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

/** Read a row back by id via raw SQL (no repository retrieval function exists). */
async function selectRow(id: string): Promise<Record<string, unknown> | undefined> {
  const db = getDatabase();
  const raw = db as unknown as {
    all(q: ReturnType<typeof sql>): Promise<any[]>;
    get(q: ReturnType<typeof sql>): Promise<any>;
    run(q: ReturnType<typeof sql>): Promise<unknown>;
  };
  return raw.get(sql`SELECT * FROM ai_chat_audit_events WHERE id = ${id}`) as
    | Record<string, unknown>
    | undefined;
}

describe("insertAiChatAuditEvent", () => {
  it("inserts a complete row and reads it back with equal columns", async () => {
    const row = makeRow({ id: "evt-1", error_class: "UpstreamTimeout", prompt_redacted: 1, response_redacted: 1 });
    await insertAiChatAuditEvent(row);

    const stored = await selectRow("evt-1");
    expect(stored).toBeDefined();
    expect(stored?.id).toBe("evt-1");
    expect(stored?.actor).toBe("user-1");
    expect(stored?.action).toBe("send_message");
    expect(stored?.request_id).toBe("req-1");
    expect(stored?.session_id).toBe("sess-1");
    expect(stored?.outcome).toBe("success");
    expect(stored?.timestamp).toBe(1_700_000_000);
    expect(stored?.retry_count).toBe(0);
    expect(stored?.error_class).toBe("UpstreamTimeout");
    expect(stored?.prompt_redacted).toBe(1);
    expect(stored?.response_redacted).toBe(1);
  });

  it("stores NULL for error_class and 0 for redaction flags without coercion", async () => {
    const row = makeRow({
      id: "evt-2",
      error_class: null,
      prompt_redacted: 0,
      response_redacted: 0,
    });
    await insertAiChatAuditEvent(row);

    const stored = await selectRow("evt-2");
    expect(stored?.error_class).toBeNull();
    expect(stored?.prompt_redacted).toBe(0);
    expect(stored?.response_redacted).toBe(0);
  });

  it("retrieves two rows for the same session in descending timestamp order and by id", async () => {
    const early = makeRow({ id: "early", session_id: "sess-shared", timestamp: 1_000 });
    const late = makeRow({ id: "late", session_id: "sess-shared", timestamp: 2_000 });
    await insertAiChatAuditEvent(early);
    await insertAiChatAuditEvent(late);

    const db = getDatabase();
    const raw = db as unknown as {
      all(q: ReturnType<typeof sql>): Promise<any[]>;
      get(q: ReturnType<typeof sql>): Promise<any>;
      run(q: ReturnType<typeof sql>): Promise<unknown>;
    };
    const ordered = await raw.all(sql`SELECT id, timestamp FROM ai_chat_audit_events WHERE session_id = ${"sess-shared"} ORDER BY timestamp DESC`) as Array<{ id: string; timestamp: number }>;

    expect(ordered.map((r) => r.id)).toEqual(["late", "early"]);
    expect(ordered[0]!.timestamp).toBe(2_000);
    expect(ordered[1]!.timestamp).toBe(1_000);

    // Both independently retrievable by id.
    expect((await selectRow("early"))?.id).toBe("early");
    expect((await selectRow("late"))?.id).toBe("late");
  });

  it("throws when the audit table is absent (no silent drop)", async () => {
    // Fresh temp DB with no migrations applied — the table does not exist.
    await closeDatabase();
    const noMigrationDir = join(tmpdir(), `llm-gateway-audit-nomig-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    tempDir = noMigrationDir;
    openDatabase({ GATEWAY_DB_PATH: join(noMigrationDir, "nomig.db") });

    await expect(insertAiChatAuditEvent(makeRow({ id: "evt-no-table" }))).rejects.toThrow();
  });
});
