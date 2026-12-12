/**
 * Phase 11.1 — SQLite persistence smoke (throwaway verification script).
 *
 * Exercises the real Drizzle boot data path end-to-end on the default SQLite
 * dialect, without a real HTTP listen or live upstream:
 *   1. openDatabase + runMigrations (clean temp DB)
 *   2. seedFromConfig (writes models/chain/gateway_config)
 *   3. read back via the repository (getAllModels / getChainByName / getGatewayConfig)
 *   4. create a model via the admin route (app.inject POST /admin/models)
 *   5. hit /healthz via app.inject
 *   6. closeDatabase + reopen at the SAME path → confirm all rows survived restart
 *
 * Run: pnpm exec tsx scripts/smoke-sqlite-persistence.ts
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { closeDatabase, openDatabase, getDatabase } from "../src/db/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { getAllModels, getChainByName, getGatewayConfig, getModelByName } from "../src/db/repository.js";
import { seedFromConfig } from "../src/db/seed.js";

const GATEWAY_AUTH_TOKEN = "smoke-token";
const tempDir = join(tmpdir(), `llm-gateway-smoke-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const dbPath = join(tempDir, "smoke.db");

function smokeConfig(): AppConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
    upstreamBaseUrl: "https://stub-upstream.example/v1",
    defaultModel: "glm-5.1",
    requestTimeoutMs: 30_000,
    maxRetries: 0,
    maxBodySizeKb: 1024,
    healthProbeEnabled: false,
    gatewayAuthToken: GATEWAY_AUTH_TOKEN,
    workspace: { enabled: false },
    rateLimitRpm: 60,
    circuitBreakerFailureThreshold: 5,
    circuitBreakerCooldownMs: 30000,
    rateLimitMapMaxEntries: 10000,
    healthProbeQuorum: "all",
    models: [
      {
        name: "glm-5.1",
        upstreamModel: "glm-5.1",
        baseUrl: "https://stub-upstream.example/v1",
        apiKey: "stub-api-key",
        apiKeyEnv: "STUB_API_KEY",
        ownedBy: "zhipu",
        created: 1_718_000_000,
        supportsTools: true,
        supportsStreaming: true,
        inputModalities: ["text"],
        outputModalities: ["text"],
        unknownFieldMode: "warn",
        unknownFieldWindowRequests: 100,
        upstreamSurface: "chat-completions",
      },
    ],
    modelChains: [],
  };
}

async function main(): Promise<void> {
  let failures = 0;
  const assert = (label: string, cond: boolean): void => {
    if (cond) {
      console.log(`  ✓ ${label}`);
    } else {
      console.error(`  ✗ ${label}`);
      failures += 1;
    }
  };

  console.log("Phase 11.1 — SQLite persistence smoke");
  console.log(`  DB: ${dbPath}`);

  // --- Boot 1: open + migrate + seed ---
  console.log("1. openDatabase + runMigrations + seedFromConfig");
  const db1 = openDatabase({ GATEWAY_DB_PATH: dbPath });
  await runMigrations(db1, allMigrations);
  await seedFromConfig(smokeConfig());
  assert("migrations + seed completed without error", true);

  const seededModels = await getAllModels();
  assert("seeded 1 model (glm-5.1)", seededModels.length === 1 && seededModels[0]!.name === "glm-5.1");
  const seededConfig = await getGatewayConfig();
  assert("gateway_config singleton seeded", seededConfig !== null && seededConfig.id === 1);

  // --- Admin + healthz over app.inject (no real listen) ---
  console.log("2. POST /admin/models + GET /healthz via app.inject");
  const app = createApp({ config: smokeConfig() });
  try {
    const created = await app.inject({
      method: "POST",
      url: "/admin/models",
      headers: { "x-api-key": GATEWAY_AUTH_TOKEN, "content-type": "application/json" },
      payload: {
        name: "smoke-model",
        upstream_model: "smoke-upstream",
        base_url: "https://stub-upstream.example/v1",
        api_key_env: "SMOKE_KEY",
      },
    });
    assert("POST /admin/models → 201", created.statusCode === 201);

    const healthz = await app.inject({ method: "GET", url: "/healthz" });
    assert("GET /healthz → 200", healthz.statusCode === 200);

    const viaAdmin = await getModelByName("smoke-model");
    assert("smoke-model persisted via repo", viaAdmin !== null && viaAdmin.name === "smoke-model");
  } finally {
    await app.close();
  }

  // --- Restart: close + reopen at SAME path ---
  console.log("3. closeDatabase + reopen at same path (restart simulation)");
  await closeDatabase();
  const db2 = openDatabase({ GATEWAY_DB_PATH: dbPath });
  await runMigrations(db2, allMigrations); // idempotent re-run on restart
  assert("re-opened + re-migrated without error", true);

  const afterRestart = await getAllModels();
  const names = afterRestart.map((m) => m.name).sort();
  assert("both models survived restart", afterRestart.length === 2 && names.includes("glm-5.1") && names.includes("smoke-model"));

  const configAfterRestart = await getGatewayConfig();
  assert("gateway_config survived restart", configAfterRestart !== null && configAfterRestart.default_model === "glm-5.1");

  await closeDatabase();
  rmSync(tempDir, { recursive: true, force: true });

  console.log("");
  if (failures === 0) {
    console.log("✅ Phase 11.1 SQLite smoke: all checks passed");
    process.exit(0);
  }
  console.error(`❌ Phase 11.1 SQLite smoke: ${failures} check(s) failed`);
  process.exit(1);
}

void main().catch((error) => {
  console.error("Smoke script threw:", error);
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
