// Seeds the gateway's SQLite DB from the live-e2e gateway config BEFORE the
// gateway boots.
//
// Why this exists: `server.ts`'s `main()` runs `openDatabase → runMigrations →
// loadConfigForRuntime → applyDatabaseFallbackConfig`, which reads models from
// the DB (not from the YAML) at runtime. It does NOT call `seedFromConfig` —
// models enter the DB only via an explicit seed (see
// `scripts/smoke-sqlite-persistence.ts`'s boot path). On a fresh ephemeral CI
// runner the DB is empty, so the gateway would boot with zero models and 404
// every request. This script runs the same `openDatabase → runMigrations →
// seedFromConfig` path against the live-e2e config so the subsequently-started
// gateway reads a seeded DB.
//
// This is CI/infra only — no app source changes. It imports existing exported
// functions (`loadConfig`, `seedFromConfig`, `openDatabase`, `runMigrations`)
// and runs under `tsx` so it can resolve the TS source directly. Plain JS here
// (no TS annotations) because Node loads `.mjs` as plain ESM, bypassing tsx's
// TS transform — TS annotations would be a SyntaxError under that loader.
//
// Usage (run before `node dist/server.js`, against the same GATEWAY_DB_PATH):
//   GATEWAY_CONFIG_PATH=./gateway.config.live-e2e.yaml \
//   GATEWAY_DB_PATH=./data/gateway.db \
//   pnpm exec tsx .github/live-e2e/seed-db.mjs

import { loadConfig } from "../../src/config.js";
import { closeDatabase, openDatabase } from "../../src/db/index.js";
import { allMigrations } from "../../src/db/migrations/all.js";
import { runMigrations } from "../../src/db/migrations/index.js";
import { seedFromConfig } from "../../src/db/seed.js";

async function main() {
  const config = loadConfig(process.env);
  const db = openDatabase(process.env);
  await runMigrations(db, allMigrations);
  await seedFromConfig(config);
  await closeDatabase();
  console.log(
    `[live-e2e seed] seeded ${config.models.length} model(s) from ${process.env.GATEWAY_CONFIG_PATH}`,
  );
}

await main();
