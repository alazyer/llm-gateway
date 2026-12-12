import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const persistFail = vi.hoisted(() => ({ flag: false, callCount: 0 }));

vi.mock("../src/db/ai-chat-repository.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/ai-chat-repository.js")>();
  return {
    ...actual,
    insertAiChatMessage: vi.fn(async (...args: Parameters<typeof actual.insertAiChatMessage>) => {
      persistFail.callCount += 1;
      if (persistFail.flag && persistFail.callCount > 1) {
        throw new Error("Simulated DB failure on second insert");
      }
      return actual.insertAiChatMessage(...args);
    }),
    touchAiChatSession: vi.fn(async (...args: Parameters<typeof actual.touchAiChatSession>) => {
      if (persistFail.flag) {
        throw new Error("Simulated DB failure");
      }
      return actual.touchAiChatSession(...args);
    }),
  };
});

import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { closeDatabase, getDatabase, openDatabase } from "../src/db/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { resetCircuitBreakers } from "../src/upstream/circuit-breaker.js";
import type { ChatCompletionsTransport } from "../src/upstream/chat-completions-client.js";
import { UpstreamHttpError } from "../src/upstream/chat-completions-client.js";
import type { ChatCompletionRequest, ChatCompletionResponse } from "../src/contracts.js";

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

function unparseableObject(): ChatCompletionResponse {
  return { toJSON: () => undefined } as unknown as ChatCompletionResponse;
}

function validChatResponse(content = "Hello!"): ChatCompletionResponse {
  return {
    id: "chatcmpl_valid",
    model: "glm-5.1",
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop", index: 0 }],
    usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
  } as unknown as ChatCompletionResponse;
}

function createMockClient(
  createCompletionFn: (request: ChatCompletionRequest) => Promise<ChatCompletionResponse>,
): ChatCompletionsTransport {
  return {
    createCompletion: vi.fn(createCompletionFn) as ChatCompletionsTransport["createCompletion"],
    createCompletionStream: vi.fn(async () => {
      throw new Error("Not implemented in mock");
    }) as ChatCompletionsTransport["createCompletionStream"],
  };
}

beforeEach(async () => {
  persistFail.flag = false;
  persistFail.callCount = 0;
  await closeDatabase();
  resetCircuitBreakers();
  tempDir = join(tmpdir(), `llm-gateway-json-parse-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(db, allMigrations);
});

afterEach(async () => {
  persistFail.flag = false;
  persistFail.callCount = 0;
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("AI Chat JSON.parse guard", () => {
  it("malformed upstream 200 produces 502 with UPSTREAM_INVALID_RESPONSE", async () => {
    const client = createMockClient(async () => unparseableObject());
    const app = createApp({ config: baseConfig(), client });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/ai-chat/messages",
        headers: {
          "x-api-key": GATEWAY_AUTH_TOKEN,
          "x-user-id": "user-parse-502",
        },
        payload: {
          prompt: "hello",
          stream: false,
          clientMessageId: randomUUID(),
        },
      });

      expect(response.statusCode).toBe(502);
      const body = response.json() as { error: { code: string; retryable: boolean; retryCount: number; errorClass: string; message: string } };
      expect(body.error.code).toBe("UPSTREAM_INVALID_RESPONSE");
      expect(body.error.retryable).toBe(false);
      expect(body.error.retryCount).toBe(0);
      expect(body.error.errorClass).toBe("UPSTREAM_INVALID_RESPONSE");
      expect(body.error.message).toContain("invalid response");
    } finally {
      await app.close();
    }
  });

  it("valid JSON 200 response is unaffected", async () => {
    const client = createMockClient(async () => validChatResponse("Hello!"));
    const app = createApp({ config: baseConfig(), client });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/ai-chat/messages",
        headers: {
          "x-api-key": GATEWAY_AUTH_TOKEN,
          "x-user-id": "user-parse-valid",
        },
        payload: {
          prompt: "hello",
          stream: false,
          clientMessageId: randomUUID(),
        },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { assistantMessage: { content: string }; usage: { inputTokens: number; outputTokens: number; totalTokens: number } };
      expect(body.assistantMessage.content).toBe("Hello!");
      expect(body.usage.inputTokens).toBe(2);
      expect(body.usage.outputTokens).toBe(1);
      expect(body.usage.totalTokens).toBe(3);

      const raw = getDatabase() as unknown as {
        get(query: ReturnType<typeof sql>): Promise<{ status: string; content: string }>;
      };
      const msgRow = await raw.get(sql`SELECT status, content FROM ai_chat_messages WHERE role = 'assistant' ORDER BY created_at DESC LIMIT 1`);
      expect(msgRow.status).toBe("done");
      expect(msgRow.content).toBe("Hello!");
    } finally {
      await app.close();
    }
  });

  it("failed assistant message persisted on parse failure", async () => {
    const client = createMockClient(async () => unparseableObject());
    const app = createApp({ config: baseConfig(), client });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/ai-chat/messages",
        headers: {
          "x-api-key": GATEWAY_AUTH_TOKEN,
          "x-user-id": "user-parse-persist",
        },
        payload: {
          prompt: "hello",
          stream: false,
          clientMessageId: randomUUID(),
        },
      });

      expect(response.statusCode).toBe(502);

      const raw = getDatabase() as unknown as {
        get(query: ReturnType<typeof sql>): Promise<{ status: string; content: string; role: string }>;
      };
      const msgRow = await raw.get(sql`SELECT status, content, role FROM ai_chat_messages WHERE role = 'assistant' ORDER BY created_at DESC LIMIT 1`);
      expect(msgRow.status).toBe("failed");
      expect(msgRow.content).toBe("");
      expect(msgRow.role).toBe("assistant");
    } finally {
      await app.close();
    }
  });

  it("audit event emitted on parse failure", async () => {
    const client = createMockClient(async () => unparseableObject());
    const app = createApp({ config: baseConfig(), client });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/ai-chat/messages",
        headers: {
          "x-api-key": GATEWAY_AUTH_TOKEN,
          "x-user-id": "user-parse-audit",
        },
        payload: {
          prompt: "hello",
          stream: false,
          clientMessageId: randomUUID(),
        },
      });

      expect(response.statusCode).toBe(502);
      const body = response.json() as { error: { requestId: string } };

      const raw = getDatabase() as unknown as {
        get(query: ReturnType<typeof sql>): Promise<{ outcome: string; error_class: string | null; action: string; actor: string }>;
      };
      const auditRow = await raw.get(sql`SELECT outcome, error_class, action, actor FROM ai_chat_audit_events WHERE request_id = ${body.error.requestId} ORDER BY timestamp DESC LIMIT 1`);
      expect(auditRow.outcome).toBe("failed");
      expect(auditRow.error_class).toBe("UPSTREAM_INVALID_RESPONSE");
      expect(auditRow.action).toBe("send");
      expect(auditRow.actor).toBe("user-parse-audit");
    } finally {
      await app.close();
    }
  });

  it("persistence failure does not suppress 502", async () => {
    persistFail.flag = true;
    const client = createMockClient(async () => unparseableObject());
    const app = createApp({ config: baseConfig(), client });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/ai-chat/messages",
        headers: {
          "x-api-key": GATEWAY_AUTH_TOKEN,
          "x-user-id": "user-parse-db-fail",
        },
        payload: {
          prompt: "hello",
          stream: false,
          clientMessageId: randomUUID(),
        },
      });

      expect(response.statusCode).toBe(502);
      const body = response.json() as { error: { code: string; retryable: boolean } };
      expect(body.error.code).toBe("UPSTREAM_INVALID_RESPONSE");
      expect(body.error.retryable).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("upstream error (statusCode >= 400) path unaffected", async () => {
    const client = createMockClient(async () => {
      throw new UpstreamHttpError(503, "Service Unavailable", JSON.stringify({ error: { message: "temporarily unavailable" } }));
    });
    const app = createApp({ config: baseConfig(), client });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/ai-chat/messages",
        headers: {
          "x-api-key": GATEWAY_AUTH_TOKEN,
          "x-user-id": "user-parse-upstream-err",
        },
        payload: {
          prompt: "hello",
          stream: false,
          clientMessageId: randomUUID(),
        },
      });

      expect(response.statusCode).toBe(503);
      const body = response.json() as { error: { code: string } };
      expect(body.error.code).not.toBe("UPSTREAM_INVALID_RESPONSE");
      expect(body.error.code).toBe("UPSTREAM_UNAVAILABLE");
    } finally {
      await app.close();
    }
  });
});
