import type { Migration } from "./index.js";

import type { MigrationAsync } from "./index.js";
import { migration013PostgresBaseline } from "./013-postgres-baseline.js";

import { migration001Initial } from "./001-initial.js";
import { migration002AiChat } from "./002-ai-chat.js";
import { migration003AiChatAuditEvents } from "./003-ai-chat-audit-events.js";
import { migration004AiChatModelTitle } from "./004-ai-chat-model-title.js";
import { migration005ModelImageInput } from "./005-model-image-input.js";
import { migration006ModelModalities } from "./006-model-modalities.js";
import { migration007AiChatSessionLifecycle } from "./007-ai-chat-session-lifecycle.js";
import { migration008ModelContextWindow } from "./008-model-context-window.js";
import { migration009ModelUpstreamSurface } from "./009-model-upstream-surface.js";
import { migration010GatewayConfigFeatureFlags } from "./010-gateway-config-feature-flags.js";
import { migration011GatewayConfigResilience } from "./011-gateway-config-resilience.js";
import { migration012WorkspacePersistence } from "./012-workspace-persistence.js";

/**
 * Ordered list of all known migrations.
 * Add new migrations here as they are created.
 */
export const allMigrations: Migration[] = [
  migration001Initial,
  migration002AiChat,
  migration003AiChatAuditEvents,
  migration004AiChatModelTitle,
  migration005ModelImageInput,
  migration006ModelModalities,
  migration007AiChatSessionLifecycle,
  migration008ModelContextWindow,
  migration009ModelUpstreamSurface,
  migration010GatewayConfigFeatureFlags,
  migration011GatewayConfigResilience,
  migration012WorkspacePersistence,
];

// ---------------------------------------------------------------------------
// Async (multi-dialect) migration registry — additive, not yet wired into boot
// ---------------------------------------------------------------------------
//
// Phase 2 introduces the async Drizzle runner as standalone code. Migrations
// 001–012 remain synchronous (`Migration`) until Phase 8 converts them. The
// only async migration today is the PostgreSQL baseline (013), which brings a
// fresh Postgres database to schema parity. Phase 8 collapses this registry
// into `allMigrations` once 001–012 are converted.

/**
 * Ordered list of async migrations. Currently only the Postgres baseline; the
 * historical 001–012 join this list in Phase 8 when they are converted to
 * `MigrationAsync`.
 */
export const allAsyncMigrations: MigrationAsync[] = [
  migration013PostgresBaseline,
];

