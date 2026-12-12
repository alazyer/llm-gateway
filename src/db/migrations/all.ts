import type { Migration } from "./index.js";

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
import { migration013PostgresBaseline } from "./013-postgres-baseline.js";
import { migration014CopilotProxyMaxPayload } from "./014-copilot-proxy-max-payload.js";
import { migration015AiChatBigintTimestamps } from "./015-ai-chat-bigint-timestamps.js";

/**
 * Ordered list of all known migrations.
 *
 * All migrations are async (`Migration`) over a Drizzle connection; the runner
 * applies only those with `version > currentVersion`. Migration 013 is the
 * PostgreSQL baseline (a no-op on SQLite). Add new migrations here as they are
 * created.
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
  migration013PostgresBaseline,
  migration014CopilotProxyMaxPayload,
  migration015AiChatBigintTimestamps,
];
