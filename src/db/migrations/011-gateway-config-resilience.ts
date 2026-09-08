import { sql } from "drizzle-orm";

import type { Migration } from "./index.js";

/**
 * Migration 011: add the resilience-hardening columns to `gateway_config`.
 *
 * Four runtime settings move from hard-coded defaults into the DB singleton so
 * the web admin (and `applyDatabaseFallbackConfig`) can manage them alongside
 * the migration-010 feature flags:
 *
 * - `circuit_breaker_failure_threshold` (default 5) — consecutive transient
 *   failures before a per-model circuit breaker opens.
 * - `circuit_breaker_cooldown_ms` (default 30000) — how long an open breaker
 *   short-circuits before allowing a half-open probe.
 * - `rate_limit_map_max_entries` (default 10000) — size cap on the in-memory
 *   rate-limit Map, with eviction of idle/oldest keys on overflow.
 * - `health_probe_quorum` (default "all") — quorum policy for the multi-model
 *   `/healthz` aggregation ("all" or "majority").
 *
 * Each column defaults to the *current* behavior so existing rows are
 * unchanged by the migration: INTEGER for counts/durations and a single TEXT
 * for the quorum enum (mirroring the TEXT conventions used elsewhere in the
 * gateway_config row).
 */
export const migration011GatewayConfigResilience: Migration = {
  version: 11,
  name: "gateway_config_resilience",
  async up(db) {
    const raw = db as unknown as { run(query: ReturnType<typeof sql>): Promise<unknown> };

    await raw.run(sql`
      ALTER TABLE gateway_config ADD COLUMN circuit_breaker_failure_threshold INTEGER NOT NULL DEFAULT 5
    `);
    await raw.run(sql`
      ALTER TABLE gateway_config ADD COLUMN circuit_breaker_cooldown_ms INTEGER NOT NULL DEFAULT 30000
    `);
    await raw.run(sql`
      ALTER TABLE gateway_config ADD COLUMN rate_limit_map_max_entries INTEGER NOT NULL DEFAULT 10000
    `);
    await raw.run(sql`
      ALTER TABLE gateway_config ADD COLUMN health_probe_quorum TEXT NOT NULL DEFAULT 'all'
    `);
  },
};
