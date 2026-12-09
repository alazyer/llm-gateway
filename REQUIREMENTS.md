# Requirements

## Scope & Objective
Maintain and deliver production-ready features for `llm-gateway` under Cronus SDLC governance with strict typecheck and test verification.

## Core Requirements
- **Admin/Data Credential Separation**: `ADMIN_AUTH_TOKEN` (when set) exclusively authorizes `/admin/*` and must differ from `gateway_auth_token_env`; `/admin/*` fails closed when unauthenticated.
- **Durable Workspace Persistence**: `WORKSPACE_STORAGE_BACKEND=db` persists workspaces, model configs, token hashes/revocations, members, and usage records in SQLite/PostgreSQL across restarts.
- **Workspace Token Scope Hierarchy**: `wks_` tokens enforce `read` (`GET`/`HEAD`) and `write` (mutations/inference) scopes (`admin > write > read`) with protocol-matched `403` `permission_error` responses.
- **Workspace Model Allow-List & Aliases**: Per-workspace `aliases` expand via own-property lookup and non-empty `allowedModels` restrict inference (`/responses`, `/v1/responses`, `/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`) and Web AI Chat (`POST /api/ai-chat/messages`) with HTTP `403`.
- **Authenticated `X-Workspace-Id` Resolution**: `registerWorkspaceAuth` runs before `registerWorkspaceContext`; unauthenticated `X-Workspace-Id` probes (even when `gatewayAuthToken` is unset) and unrecognized non-`wks_` tokens fail with `401`, and mismatched `X-Workspace-Id` headers on `wks_` token requests fail with `403` (`permission_error`).
- **Workspace Usage Resilience & Admin API Validation**: Async workspace usage writes (`recordRequestUsage` and `registerUsageTracking`) are awaited/caught so transient DB errors never trigger unhandled rejections, `InMemoryWorkspaceStorage` bounds retained usage records (`MAX_IN_MEMORY_USAGE_RECORDS = 10_000`), prototype-key model names do not produce `NaN` costs, and `/admin/workspaces/*` supports `POST /admin/workspaces/:id/members`, strict Zod query/body validation, token-purge on workspace deletion, active-workspace checks on credential creation, and owner-membership protection against removal or demotion.
- **Rate-Limit Spoofing Defense & Global Copilot Proxy Isolation**: Per-IP rate limiting activates whenever `gatewayAuthToken` or `workspace.enabled` is configured, keys on `sha256(token)` only for verified credentials while caching validated `WorkspaceToken` records on `request.workspaceToken` to avoid duplicate DB lookups/writes, sweeps expired timestamp arrays on Map overflow, exempts `/admin/*` mutations, and blocks tenant `wks_` tokens from global `/api/proxy-token` and `/api/channels` endpoints with `403` (`permission_error`).
- **Copilot Proxy Stream Lifecycle, Multi-Connection Persistence & Admin Namespace Safety**: Copilot Proxy streaming retains `stream_delta (usage)` onto `stream_done` when terminal usage is omitted, cancels unsettled upstream handles (`handle.cancel()`) on early stream abort to prevent `inFlight` leaks, deactivates removed models or falls back to healthy peer connections in `CopilotProxyConnectionRegistry`, rejects cross-table model/chain name collisions (`409`), chain nesting (`400`), and empty `PUT` updates (`400`) on `/admin/models` and `/admin/chains`, and validates Web AI Chat base64 `dataUrl` prefixes/runtime model readiness before DB session writes.

## Acceptance Criteria
- Codebase must pass `pnpm typecheck` without errors.
- All unit and e2e tests must pass via `pnpm test` / `pnpm test:unit`.
- Cronus Gate 1–4 (`cronus run`) must complete with `Spec Freshness: FRESH` and `Gate 4 Verification: PASSED`.
