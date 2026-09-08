import { createApp } from "./app.js";
import { loadConfigForRuntime } from "./config.js";
import { closeDatabase, openDatabase } from "./db/index.js";
import { allMigrations } from "./db/migrations/all.js";
import { runMigrations } from "./db/migrations/index.js";
import { applyDatabaseFallbackConfig } from "./runtime-config.js";
import { initRepositoryLogger } from "./db/repository.js";

const db = openDatabase();
await runMigrations(db, allMigrations);
const { config: loadedConfig, sourcePresence } = loadConfigForRuntime();
const config = await applyDatabaseFallbackConfig(loadedConfig, sourcePresence, process.env);
const app = createApp({ config });
// D1: route DB status-transition logs through the Fastify logger so the
// gateway's redaction policy applies. Wired after createApp returns app.log
// and before app.listen.
initRepositoryLogger(app.log);

const shutdownSignals = ["SIGINT", "SIGTERM"] as const;

for (const signal of shutdownSignals) {
  process.once(signal, () => {
    void app.close().finally(async () => {
      await closeDatabase();
      process.exit(0);
    });
  });
}

try {
  await app.listen({
    host: config.host,
    port: config.port,
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Failed to start server: ${message}`);
  await closeDatabase();
  process.exit(1);
}
