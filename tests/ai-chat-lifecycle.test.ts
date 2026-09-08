import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { closeDatabase, getDatabase, openDatabase } from "../src/db/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import { runMigrations } from "../src/db/migrations/index.js";

const GATEWAY_AUTH_TOKEN = "test-chat-token";
let tempDir = "";

function baseConfig(): AppConfig {
  return {
    host: "127.0.0.1",
    port: 3001,
    logLevel: "silent",
    upstreamBaseUrl: "https://provider.example/v1",
    defaultModel: "glm-5.1",
    requestTimeoutMs: 30000,
    maxRetries: 0,
    maxBodySizeKb: 1024,
    healthProbeEnabled: false,
    gatewayAuthToken: GATEWAY_AUTH_TOKEN,
    models: [
      {
        name: "glm-5.1",
        upstreamModel: "glm-5.1",
        baseUrl: "https://provider.example/v1",
        apiKey: "secret-key",
        apiKeyEnv: "GLM5_KEY",
        ownedBy: "zhipu",
        created: 1_718_000_000,
        supportsTools: true,
        supportsStreaming: true,
        inputModalities: ["text"],
        outputModalities: ["text"],
        unknownFieldMode: "warn",
      },
    ],
  };
}

/** Single-turn upstream mock that returns a small JSON completion. */
function singleTurnMock(): ReturnType<typeof vi.fn> {
  return vi.fn(async () => new Response(JSON.stringify({
    id: "chatcmpl_lifecycle",
    model: "glm-5.1",
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop", index: 0 }],
    usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
  }), { status: 200, headers: { "content-type": "application/json" } }));
}

const AUTH_HEADERS = { "x-api-key": GATEWAY_AUTH_TOKEN, "x-user-id": "llm-gateway" };

/** Send a message to create a session implicitly, returning the sessionId. */
async function createSession(
  app: { inject: (opts: unknown) => Promise<{ statusCode: number; json: () => unknown }> },
  userId: string,
  prompt = "hello",
): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/ai-chat/messages",
    headers: { "x-api-key": GATEWAY_AUTH_TOKEN, "x-user-id": userId },
    payload: { prompt, stream: false, clientMessageId: randomUUID() },
  });
  expect(response.statusCode).toBe(200);
  const body = response.json() as { sessionId: string };
  return body.sessionId;
}

interface AuditRow {
  actor: string;
  action: string;
  outcome: string;
  session_id: string;
  prompt_redacted: number;
  response_redacted: number;
}

/**
 * Structural view of the raw-SQL read methods on the Drizzle union. The union
 * exposes dialect-specific members; this cast lets us run raw SELECTs in tests
 * without a dialect branch. See `src/db/migrations/index.ts` for the rationale.
 */
interface RawSqlDb {
  all(query: ReturnType<typeof sql>): Promise<unknown[]>;
  get(query: ReturnType<typeof sql>): Promise<unknown>;
}

function rawDb(): RawSqlDb {
  return getDatabase() as unknown as RawSqlDb;
}

async function auditEventsFor(sessionId: string, action?: string): Promise<AuditRow[]> {
  const raw = rawDb();
  const rows = action
    ? await raw.all(sql`SELECT actor, action, outcome, session_id, prompt_redacted, response_redacted
       FROM ai_chat_audit_events WHERE session_id = ${sessionId} AND action = ${action} ORDER BY timestamp ASC`)
    : await raw.all(sql`SELECT actor, action, outcome, session_id, prompt_redacted, response_redacted
       FROM ai_chat_audit_events WHERE session_id = ${sessionId} ORDER BY timestamp ASC`);
  return rows as AuditRow[];
}

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(tmpdir(), `llm-gateway-lifecycle-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(db, allMigrations);
});

afterEach(async () => {
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("Chat session lifecycle — archive / unarchive", () => {
  it("owner archives a session and it is excluded from the default list (6.1)", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const sessionId = await createSession(app, "llm-gateway");

      const archive = await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: AUTH_HEADERS,
        payload: { archived: true },
      });
      expect(archive.statusCode).toBe(200);
      const archivedBody = archive.json() as {
        archived: boolean;
        archivedAt: number | null;
        updatedAt: number;
      };
      expect(archivedBody.archived).toBe(true);
      expect(archivedBody.archivedAt).toBeGreaterThan(0);
      expect(archivedBody.updatedAt).toBeGreaterThan(0);

      // Default list excludes the archived session.
      const defaultList = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions",
        headers: AUTH_HEADERS,
      });
      const defaultBody = defaultList.json() as { data: Array<{ sessionId: string }> };
      expect(defaultBody.data.find((s) => s.sessionId === sessionId)).toBeUndefined();

      // Archived-only list includes it with archive fields.
      const archivedList = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions?archived=true",
        headers: AUTH_HEADERS,
      });
      const archivedListBody = archivedList.json() as {
        data: Array<{ sessionId: string; archived: boolean; archivedAt: number | null }>;
      };
      const found = archivedListBody.data.find((s) => s.sessionId === sessionId);
      expect(found).toBeDefined();
      expect(found?.archived).toBe(true);
      expect(found?.archivedAt).toBeGreaterThan(0);

      const audit = await auditEventsFor(sessionId, "archive");
      expect(audit).toHaveLength(1);
      expect(audit[0]?.outcome).toBe("completed");
      expect(audit[0]?.prompt_redacted).toBe(1);
      expect(audit[0]?.response_redacted).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("owner unarchives a session: archived false, archivedAt null, returns to default list (6.1)", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const sessionId = await createSession(app, "llm-gateway");

      await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: AUTH_HEADERS,
        payload: { archived: true },
      });

      const unarchive = await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: AUTH_HEADERS,
        payload: { archived: false },
      });
      expect(unarchive.statusCode).toBe(200);
      const body = unarchive.json() as { archived: boolean; archivedAt: number | null };
      expect(body.archived).toBe(false);
      expect(body.archivedAt).toBeNull();

      const defaultList = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions",
        headers: AUTH_HEADERS,
      });
      const defaultBody = defaultList.json() as { data: Array<{ sessionId: string; archived: boolean; archivedAt: number | null }> };
      const found = defaultBody.data.find((s) => s.sessionId === sessionId);
      expect(found).toBeDefined();
      expect(found?.archived).toBe(false);
      expect(found?.archivedAt).toBeNull();

      const audit = await auditEventsFor(sessionId, "unarchive");
      expect(audit).toHaveLength(1);
      expect(audit[0]?.outcome).toBe("completed");
    } finally {
      await app.close();
    }
  });

  it("re-archiving an already-archived session is idempotent and refreshes timestamps (6.1)", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const sessionId = await createSession(app, "llm-gateway");

      const first = await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: AUTH_HEADERS,
        payload: { archived: true },
      });
      const firstBody = first.json() as { archivedAt: number };

      const second = await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: AUTH_HEADERS,
        payload: { archived: true },
      });
      expect(second.statusCode).toBe(200);
      const secondBody = second.json() as { archived: boolean; archivedAt: number };
      expect(secondBody.archived).toBe(true);
      expect(secondBody.archivedAt).toBeGreaterThanOrEqual(firstBody.archivedAt);

      const audit = await auditEventsFor(sessionId, "archive");
      expect(audit).toHaveLength(2);
    } finally {
      await app.close();
    }
  });
});

describe("Chat session lifecycle — archive + rename atomicity (6.2)", () => {
  it("applies both title and archived in one PATCH and records both audit events", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const sessionId = await createSession(app, "llm-gateway");

      const response = await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: AUTH_HEADERS,
        payload: { title: "New Name", archived: true },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        title: string | null;
        archived: boolean;
        archivedAt: number | null;
        updatedAt: number;
      };
      expect(body.title).toBe("New Name");
      expect(body.archived).toBe(true);
      expect(body.archivedAt).toBeGreaterThan(0);

      // The single PATCH recorded BOTH an archive and a rename event.
      const archiveAudit = await auditEventsFor(sessionId, "archive");
      const renameAudit = await auditEventsFor(sessionId, "rename");
      expect(archiveAudit).toHaveLength(1);
      expect(archiveAudit[0]?.outcome).toBe("completed");
      expect(renameAudit).toHaveLength(1);
      expect(renameAudit[0]?.outcome).toBe("completed");

      // The session moved to the archived scope and carries the new title.
      const archivedList = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions?archived=true",
        headers: AUTH_HEADERS,
      });
      const archivedBody = archivedList.json() as { data: Array<{ sessionId: string; title: string | null }> };
      const found = archivedList && archivedBody.data.find((s) => s.sessionId === sessionId);
      expect(found?.title).toBe("New Name");
    } finally {
      await app.close();
    }
  });

  it("rejects a PATCH with neither title nor archived (no-op)", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const sessionId = await createSession(app, "llm-gateway");

      const response = await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: AUTH_HEADERS,
        payload: {},
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    } finally {
      await app.close();
    }
  });
});

describe("Chat session lifecycle — delete (6.3)", () => {
  it("owner deletes a session: 204, gone from list, messages cascade, audit survives", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const sessionId = await createSession(app, "llm-gateway");

      // Seed a `send` audit event so we can assert prior audit history survives.
      const priorAuditCount = (await auditEventsFor(sessionId)).length;
      expect(priorAuditCount).toBeGreaterThan(0);

      const response = await app.inject({
        method: "DELETE",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: AUTH_HEADERS,
      });
      expect(response.statusCode).toBe(204);
      expect(response.body).toBe("");

      // Session is gone from every list scope.
      for (const scope of ["false", "true", "all"]) {
        const list = await app.inject({
          method: "GET",
          url: `/api/ai-chat/sessions?archived=${scope}`,
          headers: AUTH_HEADERS,
        });
        const body = list.json() as { data: Array<{ sessionId: string }> };
        expect(body.data.find((s) => s.sessionId === sessionId)).toBeUndefined();
      }

      // Messages cascaded away.
      const messages = await app.inject({
        method: "GET",
        url: `/api/ai-chat/sessions/${sessionId}/messages`,
        headers: AUTH_HEADERS,
      });
      expect(messages.statusCode).toBe(404);

      // The delete audit event was recorded, and prior audit events survived
      // (the audit table is not FK-cascaded).
      const deleteAudit = await auditEventsFor(sessionId, "delete");
      expect(deleteAudit).toHaveLength(1);
      expect(deleteAudit[0]?.outcome).toBe("completed");
      expect((await auditEventsFor(sessionId)).length).toBe(priorAuditCount + 1);
    } finally {
      await app.close();
    }
  });
});

describe("Chat session lifecycle — clear (6.4)", () => {
  it("owner clears messages: shell preserved, messages empty, updatedAt advanced, clear audit", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const sessionId = await createSession(app, "llm-gateway", "first prompt");

      // Capture the session shell before clearing.
      const beforeList = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions",
        headers: AUTH_HEADERS,
      });
      const beforeRow = (beforeList.json() as { data: Array<{ sessionId: string; title: string | null; model: string | null; updatedAt: number }> })
        .data.find((s) => s.sessionId === sessionId);
      expect(beforeRow).toBeDefined();
      const titleBefore = beforeRow!.title;
      const modelBefore = beforeRow!.model;

      const messagesBefore = await app.inject({
        method: "GET",
        url: `/api/ai-chat/sessions/${sessionId}/messages`,
        headers: AUTH_HEADERS,
      });
      const messagesBeforeBody = messagesBefore.json() as { data: unknown[] };
      expect(messagesBeforeBody.data.length).toBeGreaterThan(0);

      const response = await app.inject({
        method: "POST",
        url: `/api/ai-chat/sessions/${sessionId}/clear`,
        headers: AUTH_HEADERS,
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { sessionId: string; updatedAt: number };
      expect(body.sessionId).toBe(sessionId);
      expect(body.updatedAt).toBeGreaterThan(beforeRow!.updatedAt);

      // Session shell preserved (title, model, id) but messages are gone.
      const afterList = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions",
        headers: AUTH_HEADERS,
      });
      const afterRow = (afterList.json() as { data: Array<{ sessionId: string; title: string | null; model: string | null }> })
        .data.find((s) => s.sessionId === sessionId);
      expect(afterRow).toBeDefined();
      expect(afterRow?.title).toBe(titleBefore);
      expect(afterRow?.model).toBe(modelBefore);

      const messagesAfter = await app.inject({
        method: "GET",
        url: `/api/ai-chat/sessions/${sessionId}/messages`,
        headers: AUTH_HEADERS,
      });
      const messagesAfterBody = messagesAfter.json() as { data: unknown[] };
      expect(messagesAfterBody.data).toHaveLength(0);

      const audit = await auditEventsFor(sessionId, "clear");
      expect(audit).toHaveLength(1);
      expect(audit[0]?.outcome).toBe("completed");
      expect(audit[0]?.prompt_redacted).toBe(1);
      expect(audit[0]?.response_redacted).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("clearing an already-empty session is idempotent", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const sessionId = await createSession(app, "llm-gateway");

      // First clear empties the session.
      const first = await app.inject({
        method: "POST",
        url: `/api/ai-chat/sessions/${sessionId}/clear`,
        headers: AUTH_HEADERS,
      });
      expect(first.statusCode).toBe(200);
      const firstBody = first.json() as { updatedAt: number };

      // Second clear on the already-empty session still succeeds and bumps updatedAt.
      const second = await app.inject({
        method: "POST",
        url: `/api/ai-chat/sessions/${sessionId}/clear`,
        headers: AUTH_HEADERS,
      });
      expect(second.statusCode).toBe(200);
      const secondBody = second.json() as { updatedAt: number };
      expect(secondBody.updatedAt).toBeGreaterThanOrEqual(firstBody.updatedAt);

      const audit = await auditEventsFor(sessionId, "clear");
      expect(audit).toHaveLength(2);
      expect(audit.every((a) => a.outcome === "completed")).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe("Chat session lifecycle — ownership / auth (6.5)", () => {
  it("non-owner is refused 403 on archive / delete / clear with denied audit and no state change", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const sessionId = await createSession(app, "owner-a");
      const intruderHeaders = { "x-api-key": GATEWAY_AUTH_TOKEN, "x-user-id": "intruder-b" };

      const archive = await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: intruderHeaders,
        payload: { archived: true },
      });
      expect(archive.statusCode).toBe(403);

      const clear = await app.inject({
        method: "POST",
        url: `/api/ai-chat/sessions/${sessionId}/clear`,
        headers: intruderHeaders,
      });
      expect(clear.statusCode).toBe(403);

      const del = await app.inject({
        method: "DELETE",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: intruderHeaders,
      });
      expect(del.statusCode).toBe(403);

      // No state changed: the session is still active and still owned by owner-a.
      const list = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN, "x-user-id": "owner-a" },
      });
      const body = list.json() as { data: Array<{ sessionId: string; archived: boolean }> };
      const found = body.data.find((s) => s.sessionId === sessionId);
      expect(found).toBeDefined();
      expect(found?.archived).toBe(false);

      // Each denied action recorded an audit event with `denied` outcome. These
      // assertions are non-vacuous: they require a row to exist (an empty result
      // would fail), guarding against the bug where the PATCH ownership-failure
      // path recorded `action: "rename"` instead of the intended `archive`.
      const archiveDenied = (await auditEventsFor(sessionId, "archive")).filter((a) => a.outcome === "denied");
      expect(archiveDenied).toHaveLength(1);
      expect(archiveDenied[0]?.actor).toBe("intruder-b");
      const clearDenied = (await auditEventsFor(sessionId, "clear")).filter((a) => a.outcome === "denied");
      expect(clearDenied).toHaveLength(1);
      expect(clearDenied[0]?.actor).toBe("intruder-b");
      const deleteDenied = (await auditEventsFor(sessionId, "delete")).filter((a) => a.outcome === "denied");
      expect(deleteDenied).toHaveLength(1);
      expect(deleteDenied[0]?.actor).toBe("intruder-b");
      // The archive attempt did NOT record a spurious denied `rename`.
      expect(await auditEventsFor(sessionId, "rename")).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("missing session resolves to 404 on archive / delete / clear (no state change)", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const ghostId = randomUUID();

      const archive = await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${ghostId}`,
        headers: AUTH_HEADERS,
        payload: { archived: true },
      });
      expect(archive.statusCode).toBe(404);
      expect(archive.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });

      const del = await app.inject({
        method: "DELETE",
        url: `/api/ai-chat/sessions/${ghostId}`,
        headers: AUTH_HEADERS,
      });
      expect(del.statusCode).toBe(404);

      const clear = await app.inject({
        method: "POST",
        url: `/api/ai-chat/sessions/${ghostId}/clear`,
        headers: AUTH_HEADERS,
      });
      expect(clear.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("missing x-user-id is 401 on archive / delete / clear (no state change)", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const sessionId = await createSession(app, "llm-gateway");
      const noUserHeaders = { "x-api-key": GATEWAY_AUTH_TOKEN };

      const archive = await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: noUserHeaders,
        payload: { archived: true },
      });
      expect(archive.statusCode).toBe(401);

      const del = await app.inject({
        method: "DELETE",
        url: `/api/ai-chat/sessions/${sessionId}`,
        headers: noUserHeaders,
      });
      expect(del.statusCode).toBe(401);

      const clear = await app.inject({
        method: "POST",
        url: `/api/ai-chat/sessions/${sessionId}/clear`,
        headers: noUserHeaders,
      });
      expect(clear.statusCode).toBe(401);

      // Session unchanged.
      const list = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions",
        headers: AUTH_HEADERS,
      });
      const body = list.json() as { data: Array<{ sessionId: string }> };
      expect(body.data.find((s) => s.sessionId === sessionId)).toBeDefined();

      // Each unauthenticated lifecycle request recorded a denied audit event
      // with an anonymous actor — not silently dropped. Queried directly by
      // actor (the rows use session_id 'unknown', so they are not reachable via
      // auditEventsFor(sessionId)). Non-vacuous: each action's row must exist.
      const anonymousRows = await rawDb().all(sql`SELECT action, outcome, actor, session_id
         FROM ai_chat_audit_events WHERE actor = 'anonymous' ORDER BY timestamp ASC`) as Array<{ action: string; outcome: string; actor: string; session_id: string }>;
      const deny = (action: string) =>
        expect(anonymousRows.find((r) => r.action === action && r.outcome === "denied" && r.session_id === "unknown")).toBeDefined();
      deny("archive");
      deny("delete");
      deny("clear");
    } finally {
      await app.close();
    }
  });
});

describe("Chat session lifecycle — list filter & summary (6.6)", () => {
  it("default excludes archived; ?archived=true returns only archived; ?archived=all returns both", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const activeId = await createSession(app, "llm-gateway", "active prompt");
      const toArchiveId = await createSession(app, "llm-gateway", "to archive");

      await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${toArchiveId}`,
        headers: AUTH_HEADERS,
        payload: { archived: true },
      });

      const defaultList = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions",
        headers: AUTH_HEADERS,
      });
      const defaultBody = defaultList.json() as { data: Array<{ sessionId: string; archived: boolean; archivedAt: number | null }> };
      const defaultIds = new Set(defaultBody.data.map((s) => s.sessionId));
      expect(defaultIds.has(activeId)).toBe(true);
      expect(defaultIds.has(toArchiveId)).toBe(false);
      // Active sessions report archived:false / archivedAt:null.
      const activeSummary = defaultBody.data.find((s) => s.sessionId === activeId);
      expect(activeSummary?.archived).toBe(false);
      expect(activeSummary?.archivedAt).toBeNull();

      const archivedList = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions?archived=true",
        headers: AUTH_HEADERS,
      });
      const archivedBody = archivedList.json() as { data: Array<{ sessionId: string; archived: boolean; archivedAt: number | null }> };
      const archivedIds = new Set(archivedBody.data.map((s) => s.sessionId));
      expect(archivedIds.has(toArchiveId)).toBe(true);
      expect(archivedIds.has(activeId)).toBe(false);
      const archivedSummary = archivedBody.data.find((s) => s.sessionId === toArchiveId);
      expect(archivedSummary?.archived).toBe(true);
      expect(archivedSummary?.archivedAt).toBeGreaterThan(0);

      const allList = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions?archived=all",
        headers: AUTH_HEADERS,
      });
      const allBody = allList.json() as { data: Array<{ sessionId: string }> };
      const allIds = new Set(allBody.data.map((s) => s.sessionId));
      expect(allIds.has(activeId)).toBe(true);
      expect(allIds.has(toArchiveId)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("rejects an invalid archived filter value with 400", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions?archived=maybe",
        headers: AUTH_HEADERS,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    } finally {
      await app.close();
    }
  });

  it("every summary carries archived and archivedAt fields", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      await createSession(app, "llm-gateway", "summary check");

      const list = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions",
        headers: AUTH_HEADERS,
      });
      const body = list.json() as { data: Array<{ archived: unknown; archivedAt: unknown }> };
      for (const session of body.data) {
        expect(typeof session.archived).toBe("boolean");
        expect(session.archivedAt === null || typeof session.archivedAt === "number").toBe(true);
      }
    } finally {
      await app.close();
    }
  });
});

describe("Chat session lifecycle — cursor pagination stability (6.7)", () => {
  it("cursor is stable within a fixed archive-filter scope; archived mutation crosses the boundary as newly-recent", async () => {
    const app = createApp({ config: baseConfig(), fetchFn: singleTurnMock() as typeof fetch });
    try {
      // Create three sessions; they sort by updatedAt DESC.
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        ids.push(await createSession(app, "llm-gateway", `prompt-${i}`));
      }

      // Page 1 of the active scope (limit 2): two most-recent sessions.
      const page1 = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions?limit=2",
        headers: AUTH_HEADERS,
      });
      const page1Body = page1.json() as { data: Array<{ sessionId: string }>; nextCursor: string | null };
      expect(page1Body.data).toHaveLength(2);
      expect(page1Body.nextCursor).not.toBeNull();
      const page1Ids = new Set(page1Body.data.map((s) => s.sessionId));

      // Following the cursor yields the remaining active session with no dupes.
      const page2 = await app.inject({
        method: "GET",
        url: `/api/ai-chat/sessions?limit=2&cursor=${encodeURIComponent(page1Body.nextCursor ?? "")}`,
        headers: AUTH_HEADERS,
      });
      const page2Body = page2.json() as { data: Array<{ sessionId: string }>; nextCursor: string | null };
      expect(page2Body.data).toHaveLength(1);
      const page2Ids = new Set(page2Body.data.map((s) => s.sessionId));
      for (const id of page2Ids) {
        expect(page1Ids.has(id)).toBe(false);
      }

      // Archiving a session bumps its updatedAt so it becomes the most-recent;
      // re-fetching the active scope's first page reflects the reorder (the
      // archived session left the active scope, and the remainder shifted up).
      const toArchive = ids[0]!;
      await app.inject({
        method: "PATCH",
        url: `/api/ai-chat/sessions/${toArchive}`,
        headers: AUTH_HEADERS,
        payload: { archived: true },
      });

      const afterArchive = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions?limit=10",
        headers: AUTH_HEADERS,
      });
      const afterArchiveBody = afterArchive.json() as { data: Array<{ sessionId: string }> };
      const afterArchiveIds = new Set(afterArchiveBody.data.map((s) => s.sessionId));
      expect(afterArchiveIds.has(toArchive)).toBe(false);
      expect(afterArchiveBody.data.length).toBe(2);

      // The archived session now appears at the top of the archived scope.
      const archivedScope = await app.inject({
        method: "GET",
        url: "/api/ai-chat/sessions?archived=true",
        headers: AUTH_HEADERS,
      });
      const archivedScopeBody = archivedScope.json() as { data: Array<{ sessionId: string }> };
      expect(archivedScopeBody.data[0]?.sessionId).toBe(toArchive);
    } finally {
      await app.close();
    }
  });
});
