import { sql } from "drizzle-orm";

import type { Migration } from "./index.js";

/**
 * Migration 010: add the feature-flag / runtime-setting columns to
 * `gateway_config`.
 *
 * These settings were previously YAML-only (with no DB column and no web admin
 * surface): `workspace_enabled`, `rate_limit_rpm`, `copilot_import_enabled`,
 * and `copilot_import_model_filter`. Moving them to the DB singleton lets the
 * web admin Settings page manage them (mirroring the `copilot_proxy_*`
 * columns) and shrinks `gateway.yaml` to a bootstrap-only file.
 *
 * Each column defaults to the *current* behavior (disabled / 0 / empty filter)
 * so existing rows are unchanged by the migration. `INTEGER` for booleans
 * (SQLite has no native bool; `=== 1` coerces, as the existing columns do) and
 * a single `TEXT` JSON column for the model filter object (`{"include":[...],
 * "exclude":[...]}`) — the same one-JSON-column convention as
 * `copilot_proxy_allowed_prefixes`.
 *
 * Side effect: `loadConfigForRuntime` hard-codes `workspace.enabled = false`
 * and `rateLimitRpm = 0`, discarding the YAML values at boot; reading them
 * from the DB (in `applyDatabaseFallbackConfig`) is now the only path by which
 * they reach the running gateway.
 */
export const migration010GatewayConfigFeatureFlags: Migration = {
  version: 10,
  name: "gateway_config_feature_flags",
  async up(db) {
    const raw = db as unknown as { run(query: ReturnType<typeof sql>): Promise<unknown> };

    await raw.run(sql`
      ALTER TABLE gateway_config ADD COLUMN workspace_enabled INTEGER NOT NULL DEFAULT 0
    `);
    await raw.run(sql`
      ALTER TABLE gateway_config ADD COLUMN rate_limit_rpm INTEGER NOT NULL DEFAULT 0
    `);
    await raw.run(sql`
      ALTER TABLE gateway_config ADD COLUMN copilot_import_enabled INTEGER NOT NULL DEFAULT 0
    `);
    await raw.run(sql`
      ALTER TABLE gateway_config ADD COLUMN copilot_import_model_filter TEXT NOT NULL DEFAULT '{}'
    `);
  },
};
