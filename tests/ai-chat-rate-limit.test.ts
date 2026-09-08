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
import { resetCircuitBreakers } from "../src/upstream/circuit-breaker.js";
import { createIpRateLimiter } from "../src/rate-limit.js";

const GATEWAY_AUTH_TOKEN = "test-chat-token";
let tempDir = "";

/**
 * A minimal ai-chat config with a SMALL `rateLimitMapMaxEntries` so the bounded
 * eviction path is exercised. The shared `createIpRateLimiter` bounds the Map
 * to `maxEntries`: on overflow (a new key arriving while at capacity) idle keys
 * are swept first, then the oldest key is evicted. This test pins that the
 * ai-chat limiter is wired with the config cap and keyed on `x-user-id`.
 */
function baseConfig(rateLimitMapMaxEntries = 3): AppConfig {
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
    rateLimitMapMaxEntries,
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

beforeEach(async () => {
  await closeDatabase();
  resetCircuitBreakers();
  tempDir = join(tmpdir(), `llm-gateway-ai-chat-rl-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(db, allMigrations);
});

afterEach(async () => {
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("Web AI Chat rate limiter (shared createIpRateLimiter)", () => {
  it("evicts under x-user-id churn without exceeding maxEntries (unit)", () => {
    // Directly unit-test the shared limiter the ai-chat route wires up: drive
    // more distinct keys than `maxEntries` and assert the Map size never exceeds
    // the cap. The ai-chat route keys on `x-user-id` (the session identity).
    const maxEntries = 3;
    const limiter = createIpRateLimiter({
      windowMs: 60_000,
      maxRequests: 5,
      maxEntries,
    });

    for (let i = 0; i < maxEntries * 3; i += 1) {
      const key = `user-${i}`;
      // First request for each new key; the limiter records and evicts on overflow.
      limiter.check(key, Date.now());
      expect(limiter.windows.size).toBeLessThanOrEqual(maxEntries);
    }

    // After churning 9 distinct users through a 3-entry cap, the Map is bounded.
    expect(limiter.windows.size).toBeLessThanOrEqual(maxEntries);
  });

  it("keeps the 429 body and rate_limited audit event byte-compatible under a bounded limiter", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: "chatcmpl_rl_bounded",
      model: "glm-5.1",
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop", index: 0 }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    // A 3-entry Map cap: drive several distinct users (more than maxEntries) so
    // the eviction path runs, then push one user past the 30-request quota and
    // assert the legacy 429 body + audit event are unchanged by the migration.
    const app = createApp({
      config: baseConfig(3),
      fetchFn: fetchMock as typeof fetch,
    });
    try {
      // Churn distinct users beyond the 3-entry cap (eviction runs in-bounds).
      for (let i = 0; i < 6; i += 1) {
        const response = await app.inject({
          method: "POST",
          url: "/api/ai-chat/messages",
          headers: { "x-api-key": GATEWAY_AUTH_TOKEN, "x-user-id": `churn-user-${i}` },
          payload: { prompt: `hello-${i}`, stream: false, clientMessageId: randomUUID() },
        });
        expect(response.statusCode).toBe(200);
      }

      // Drive the bounded user to the 30-request quota (all succeed).
      const userId = "quota-user";
      for (let i = 0; i < 30; i += 1) {
        const response = await app.inject({
          method: "POST",
          url: "/api/ai-chat/messages",
          headers: { "x-api-key": GATEWAY_AUTH_TOKEN, "x-user-id": userId },
          payload: { prompt: `hello-${i}`, stream: false, clientMessageId: randomUUID() },
        });
        expect(response.statusCode).toBe(200);
      }

      // The 31st request exceeds the quota → legacy 429 body.
      const limited = await app.inject({
        method: "POST",
        url: "/api/ai-chat/messages",
        headers: { "x-api-key": GATEWAY_AUTH_TOKEN, "x-user-id": userId },
        payload: { prompt: "one-too-many", stream: false, clientMessageId: randomUUID() },
      });

      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toMatchObject({
        error: {
          code: "RATE_LIMITED",
          retryable: true,
          errorClass: "RATE_LIMITED",
        },
      });
      const body = limited.json() as { error: { retryAfterSeconds: number; requestId: string } };
      expect(body.error.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(body.error.requestId).toMatch(/^req_/);

      // The rate_limited audit event is recorded with the legacy outcome.
      const raw = getDatabase() as unknown as {
        get(query: ReturnType<typeof sql>): Promise<{ outcome: string; error_class: string } | undefined>;
      };
      const row = await raw.get(sql`SELECT outcome, error_class FROM ai_chat_audit_events WHERE request_id = ${body.error.requestId}`);
      expect(row?.outcome).toBe("rate_limited");
      expect(row?.error_class).toBe("RATE_LIMITED");
    } finally {
      await app.close();
    }
  });
});
