# llm-gateway

`llm-gateway` is a Fastify gateway that lets clients call `/responses`-style, OpenAI `/v1/chat/completions`, or Anthropic `/v1/messages` APIs while the upstream model provider only supports `/chat/completions`. It also exposes model discovery, a sessioned web chat API, and optional Copilot proxy/admin APIs.

## What it does

- Accepts `POST /responses` and `POST /v1/responses`
- Accepts `POST /v1/chat/completions` for OpenAI-compatible clients
- Accepts `POST /v1/messages` for Anthropic-compatible clients such as Claude Code
- Accepts `POST /v1/messages/count_tokens` for Anthropic token counting
- Exposes `GET /models`, `GET /v1/models`, and per-model detail endpoints for metadata discovery
- Translates `/responses` input into `/chat/completions` messages
- Translates Anthropic `/v1/messages` requests into `/chat/completions`, including tool definitions and tool result messages
- Proxies requests to the configured upstream provider
- Translates both JSON and streaming SSE output back into a practical `/responses` shape
- Translates Anthropic JSON and streaming message responses back into Claude-compatible message/event shapes
- Exposes `GET /healthz` for basic runtime checks
- Advertises compatibility metadata such as `personality`, `model_messages`, and `base_instructions` on model records
- Exposes `/api/ai-chat/*` endpoints for the web chat UI
- Exposes `/api/proxy-token`, `/api/channels`, and `/ws/copilot-proxy` when Copilot proxy support is enabled
- Exposes `/admin/*` model, chain, status, and workspace management endpoints

## Configuration

The gateway uses a SQL database as the runtime source of truth for models, chains, and gateway settings. `GATEWAY_CONFIG_PATH` is accepted for YAML seeding and local tooling, but it is ignored by runtime startup.

Two dialects are supported, selected by `DB_DIALECT`:

- **`sqlite`** (default) — file-based, single-process, zero-config. The database file lives at `GATEWAY_DB_PATH` (default `./data/gateway.db`).
- **`postgres`** — external managed PostgreSQL via a connection pool. Set `DATABASE_URL` to a connection string (required when `DB_DIALECT=postgres`).

Both dialects share one async data-access layer (Drizzle ORM); there is no SQLite-specific runtime code path. Existing SQLite deployments are unaffected by upgrading — the default `DB_DIALECT=sqlite` produces the same on-disk database. A Postgres deployment is opt-in and starts fresh (provision via the admin APIs).

Copy `.env.example` to `.env`, copy `gateway.config.example.yaml` to `gateway.config.yaml`, then set:

- `HOST` - bind host, defaults to `0.0.0.0`
- `PORT` - bind port, defaults to `3000`
- `LOG_LEVEL` - Fastify/Pino log level, one of `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent`
- `DB_DIALECT` - persistence dialect, `sqlite` (default) or `postgres`
- `GATEWAY_DB_PATH` - SQLite database file path (only consulted when `DB_DIALECT=sqlite`); default `./data/gateway.db`
- `DATABASE_URL` - PostgreSQL connection string (required when `DB_DIALECT=postgres`); ignored otherwise
- `WORKSPACE_STORAGE_BACKEND` - `memory` (default) or `db`; restart required
- `ADMIN_AUTH_TOKEN` - optional, separate admin bearer token; must differ from the gateway token and requires a restart to change
- `GATEWAY_CONFIG_PATH` - optional YAML catalog path for seeding/tooling only; runtime startup ignores it
- provider secret env vars referenced by `api_key_env` in the YAML file

Provision models, chains, and gateway settings through the admin APIs or direct DB tooling after startup. Keep actual secrets in your shell or `.env`, not in tracked YAML files. The recommended `gateway.config.yaml` file is local-only and gitignored.

For production, set `ADMIN_AUTH_TOKEN` to a distinct secret and configure the
gateway token through the database's `gateway_auth_token_env`. The admin token
alone grants `/admin/*` access; the gateway token continues to authorize data
requests but no longer grants admin access. When `ADMIN_AUTH_TOKEN` is unset,
the gateway token retains admin access for compatibility; if neither token is
configured, admin access is denied. An empty `ADMIN_AUTH_TOKEN` is rejected.
Both tokens are restart-only. On the admin console login page, enter the admin
token and, for chat, the separate gateway token.

For durable workspace state, enable `workspace_enabled` in gateway settings and
set `WORKSPACE_STORAGE_BACKEND=db` before starting the gateway. Workspace
records, token revocations, and usage then use the configured SQL database.
The default `memory` backend loses workspace state on restart. Switching
backends does not migrate existing workspace state.

Workspace tokens require `read` scope for GET/HEAD and `write` scope for
mutations and inference; `admin` includes both but does not grant `/admin/*`
access. Per-workspace `aliases` are expanded before model lookup and non-empty
`allowedModels` restrict inference (`/responses`, `/v1/responses`,
`/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`) and Web AI
Chat (`POST /api/ai-chat/messages`) with HTTP 403 (`permission_error` /
`FORBIDDEN`); an empty `allowedModels` list permits all global models. `X-Workspace-Id`
is evaluated only after authentication and is rejected with HTTP 403
(`permission_error`) if it does not match an authenticated `wks_` token's
workspace. Public discovery (`/models`, `/v1/models`) remains unauthenticated
and global. Existing read-only tokens must be reissued with write scope to make
inference requests. `/metrics` and the Copilot WebSocket use their own
authentication settings.

**Isolation warning:** Chat session ownership uses the caller-supplied
`x-user-id` header and is not scoped per workspace. Do not rely on workspaces
alone to isolate untrusted chat tenants.

For a statically generated web app behind a same-origin reverse proxy, set
`GATEWAY_BASE_URL=/` when running `pnpm --filter llm-gateway-web generate`.
Proxy `/admin/`, `/api/ai-chat/`, and `/v1/` to the gateway and disable
response buffering for chat streams. Configure HTTPS at the proxy.
`packages/web/nginx.conf.template` provides an HTTP configuration for the
official Nginx image: mount the generated `.output/public` at
`/usr/share/nginx/html`, mount the template at
`/etc/nginx/templates/default.conf.template`, and set `GATEWAY_UPSTREAM` to
the gateway's container-reachable origin (for example `http://gateway:3000`).
Set `NGINX_ENVSUBST_FILTER=^GATEWAY_UPSTREAM$` to preserve Nginx variables.
Terminate HTTPS at a trusted ingress; this template does not configure TLS.

Each YAML entry supports:

- `name` - public model name exposed by `/v1/models`
- `upstream_model` - optional upstream model name to send to `/chat/completions`
- `base_url` - upstream provider base URL
- `api_key_env` - environment variable name holding the secret
- `api_key` is not supported inline; secrets must come from `api_key_env`
- `owned_by` - owner string returned in model discovery
- `supports_tools` - optional, defaults to `true`; reject tool requests when `false`
- `supports_streaming` - optional, defaults to `true`; reject streaming requests when `false`
- `supports_image_input` - optional, defaults to `false`; when `true`, `GET /v1/models` advertises `input_modalities: ["text", "image"]` and the web chat composer enables image attachments for the model
- `unknown_field_mode` - optional, one of `warn` or `enforce` (defaults to `warn`) for `/responses` top-level unknown fields
- `unknown_field_window_requests` - optional, rolling request window used before unknown-field counters reset (defaults to `100`)

### Web chat image attachments

The web chat composer accepts a single image attachment per message when the active model has `supports_image_input: true`. Attachments are sent as base64 data URLs in the `attachments` field of `POST /api/ai-chat/messages` and forwarded to the upstream model as OpenAI `image_url` content parts. Images are bounded to one per message and ~700 KB base64 so a request fits the default 1 MiB `max_body_size_kb` body limit; oversize or unsupported attachments are rejected with `400 VALIDATION_ERROR` rather than a generic 413. Image attachments persist with the session and restore from history on reload. If the active model does not support image input, the attach control is disabled; switching to a non-image model while an attachment is pending blocks Send with a hint to remove it or switch back, rather than silently discarding it.

The top-level YAML gateway settings also support:

- `default_model` - default model used when requests omit `model`
- `request_timeout_ms` - upstream request timeout in milliseconds (default `30000`)
- `max_retries` - retry attempts for transient upstream failures (default `0`)
- `max_body_size_kb` - request body limit in kilobytes (default `1024`)
- `gateway_auth_token_env` - environment variable name for the gateway auth token
- `health_probe_enabled` - when `true`, `/healthz` probes upstream `/models`
- `cors_origin` - allowed browser origin string, `*`, or string array
- `workspace_enabled` - enables workspace middleware and `/admin/workspaces/*`
- `copilot_proxy_enabled` - enables `/api/proxy-token`, `/api/channels`, and `/ws/copilot-proxy`
- `copilot_proxy_require_token_auth` - whether `/ws/copilot-proxy` requires a token query param
- `copilot_proxy_token_ttl_seconds` - Copilot proxy token lifetime
- `copilot_proxy_heartbeat_interval_ms` - Copilot proxy heartbeat interval
- `copilot_proxy_heartbeat_timeout_ms` - Copilot proxy heartbeat timeout
- `copilot_proxy_max_inflight_per_connection` - max in-flight proxied requests per connection
- `copilot_proxy_allowed_prefixes` - model ID prefixes allowed for Copilot proxy registrations

The gateway uses `default_model` when a request omits `model`.

### Unknown `/responses` top-level fields

Unknown top-level keys in `/responses` requests are handled per model using `unknown_field_mode`:

- `warn` (default): ignore unknown keys, continue request processing, and log field names + count only.
- `enforce`: reject with HTTP `400` and body:

```json
{
  "error": "Unknown /responses fields.",
  "unknown_fields": ["<field_name>"]
}
```

No raw field values are logged in either mode.

### Promotion gate: `warn` → `enforce`

Before promoting a model to `unknown_field_mode: enforce`, require all of:

- `/responses` regression tests pass (stream + non-stream)
- `/v1/messages` regression tests pass (stream + non-stream)
- Claude runtime compatibility tests pass
- Soak gate: zero unknown-field warnings for 3 days with at least 300 requests for that model

### Operator runbook: promote model to `enforce`

1. Keep model in `warn` and monitor unknown-field warning logs.
2. Confirm warning count is zero over the 3-day soak window with at least 300 requests.
3. Run regression tests and Claude compatibility tests.
4. Update the model entry in `gateway.config.yaml` to `unknown_field_mode: enforce`.
5. Roll out and watch logs/metrics for new 400 responses carrying `unknown_fields`.

## Run it

```bash
cp .env.example .env
cp gateway.config.example.yaml gateway.config.yaml
pnpm install
pnpm dev
```

Build and run the compiled server:

```bash
pnpm build
pnpm start
```

## Development

Node 24 and pnpm (pinned via `packageManager`) are required — CI and the
Docker image both target `node:24-alpine`.

| Script | What it does |
| --- | --- |
| `pnpm typecheck` | Fast, non-emitting TypeScript gate (`tsc --noEmit`). Runs locally on every save and in CI. |
| `pnpm test` | Root gateway suite only (`tests/**/*.test.ts`). |
| `pnpm test:all` | Root suite followed by every workspace package suite (`pnpm -r --if-present test`). |
| `pnpm build` | Emit `dist/` for the gateway and build workspace packages. |

Every pull request and push to `main` is gated by GitHub Actions
(`.github/workflows/ci.yml`) on install + typecheck + root tests + package
tests + build. A red check blocks merge.

## Runtime APIs

- **Web AI Chat:** `POST /api/ai-chat/messages`, `GET /api/ai-chat/sessions`, `GET /api/ai-chat/sessions/:sessionId/messages`
- **Admin:** `GET /admin/status`, `GET /admin/database`, `GET /admin/models`, `POST /admin/models`, `POST /admin/models/:name/activate`, `POST /admin/models/:name/deactivate`, `GET /admin/chains`, `POST /admin/chains`
- **Workspaces:** when `workspace_enabled: true`, `GET/POST /admin/workspaces` plus per-workspace model, alias, token, member (`POST/GET/PUT/DELETE /admin/workspaces/:id/members*`), and usage endpoints with validated pagination/period query parameters
- **Copilot proxy:** when `copilot_proxy_enabled: true`, `POST /api/proxy-token`, `GET /api/channels`, and `GET /ws/copilot-proxy`

## Web AI Chat validation (admin console)

The Nuxt admin console includes a **Chat** page for quick model availability validation.

1. Start the gateway (`pnpm dev` or `pnpm start`).
2. Start the web app:

```bash
pnpm --filter llm-gateway-web dev
```

3. Open the dashboard, authenticate, then go to **Chat**.
4. Select a model discovered from `GET /v1/models` and send a short prompt.

Validation behavior:

- Uses `POST /v1/chat/completions` with stream-first flow when supported by the selected model
- Applies a default 120s validation timeout
- Marks models as session-scoped `untested` / `available` / `unavailable`
- Preserves chat history when switching models and inserts a model-switch divider

## Health check

```bash
curl http://localhost:3000/healthz
```

## End-to-end verification

Two reusable helpers codify the post-merge acceptance matrix (2 prompts × 3
endpoints = 6 request/response pairs, all non-streaming). They talk to a
**live** gateway, so start one on a non-default port first:

```bash
PORT=3002 pnpm dev
```

**Shell script** — prints a Go/No-Go table, no `jq`/`node` required:

```bash
E2E_BASE_URL=http://localhost:3002 E2E_MODEL=glm-5.1 E2E_AUTH=<token> ./scripts/e2e-verify.sh
```

Set `E2E_AUTH` only when gateway auth (`gateway_auth_token_env`) is configured.
Exits `0` on 6/6 pass, `1` otherwise.

**Vitest suite** — same matrix, integrated into the test runner. It is opt-in:
set `E2E_BASE_URL` to run it, otherwise it skips so `pnpm test` stays green in
CI without a gateway.

```bash
E2E_BASE_URL=http://localhost:3002 E2E_MODEL=glm-5.1 E2E_AUTH=<token> pnpm test e2e-endpoints
```


## Logging

The gateway logs:

- incoming HTTP requests through Fastify
- `/responses` routing decisions such as selected public/upstream model
- upstream `/chat/completions` calls, failures, and status codes
- model discovery requests
- common auth headers and `apiKey` fields are redacted from logs

Suggested levels:

- `info` - normal operations and upstream calls
- `debug` - include routing and model-discovery detail
- `warn` - only warnings and errors
- `silent` - disable logs

Example response:

```json
{
  "ok": true,
  "models": 1,
  "configured": true
}
```

## Model discovery

```bash
curl http://localhost:3000/v1/models
curl http://localhost:3000/v1/models/glm-5.1
```

When a request includes the `anthropic-version` header, `/v1/models` and `/v1/models/:id` return Anthropic-style model records instead of the OpenAI-compatible shape.

Example list response:

```json
{
  "object": "list",
  "data": [
    {
      "id": "glm-5.1",
      "object": "model",
      "created": 1718000000,
      "owned_by": "zhipu",
      "permission": [],
      "root": "glm-5.1",
      "parent": null
    }
  ]
}
```

## Example JSON request

```bash
curl http://localhost:3000/v1/responses \
  -H 'content-type: application/json' \
  -d '{
    "model": "glm-5.1",
    "instructions": "Reply in one sentence.",
    "input": "Explain what this gateway does."
  }'
```

## Example Chat Completions request

```bash
curl http://localhost:3000/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{
    "model": "glm-5.1",
    "messages": [
      { "role": "user", "content": "Say hello." }
    ]
  }'
```

## Example streaming request

```bash
curl http://localhost:3000/responses \
  -H 'content-type: application/json' \
  -N \
  -d '{
    "model": "glm-5.1",
    "input": "Say hello in two short chunks.",
    "stream": true
  }'
```

## Stream events

The gateway emits these event names for streaming calls:

- `response.created`
- `response.output_item.added`
- `response.content_part.added`
- `response.output_text.delta`
- `response.output_text.done`
- `response.content_part.done`
- `response.output_item.done`
- `response.completed`
- `response.failed`

## Claude Code

Claude Code can target the gateway through `ANTHROPIC_BASE_URL` as long as the runtime catalog exposes a Claude-facing public model name such as `claude-sonnet-4-5`.

```bash
HTTP_PROXY= \
HTTPS_PROXY= \
ALL_PROXY= \
NO_PROXY=127.0.0.1,localhost \
no_proxy=127.0.0.1,localhost \
ANTHROPIC_BASE_URL=http://127.0.0.1:3000 \
ANTHROPIC_AUTH_TOKEN=dummy-local-token \
/opt/homebrew/bin/claude -p --model claude-sonnet-4-5 --debug api "Reply with OK only."
```

Notes:

- `ANTHROPIC_AUTH_TOKEN` only needs to be non-empty for the local gateway; upstream provider auth still comes from the YAML model catalog.
- `NO_PROXY` matters in environments with a corporate HTTP proxy, otherwise Claude Code may never reach `localhost`.
- The gateway should expose a public model id beginning with `claude` or `anthropic` if you want to use `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`.
- `GET /v1/models` returns Anthropic-compatible data when Claude sends `anthropic-version`.
- `POST /v1/messages?beta=true` is the main Claude Code runtime path, and Claude starts with `stream: true`, so streaming support is part of the practical validation path.
- `POST /v1/messages` maps Anthropic tool definitions and tool results onto OpenAI-compatible chat-completions tool calls, so Claude Code can use the gateway when the upstream provider supports tool calling.

## Testing

The repo splits tests into three tiers:

| Tier | What it covers | Command |
| --- | --- | --- |
| **Unit** | Translation, routing, config, and auth logic. Parallel-safe, no sockets. | `pnpm test:unit` |
| **E2e** | Boots the real gateway on an OS-assigned port (`app.listen({ port: 0 })`) and exercises all three surfaces over **real HTTP**, upstream stubbed via the `fetchFn` seam. | `pnpm test:e2e` |
| **E2e (live)** | Same matrix against a **real** gateway + live upstream LLM. Opt-in; skipped unless `E2E_BASE_URL` is set. | `pnpm test:e2e:live` |

### Always-on gate

`pnpm test` runs **both** the unit and e2e projects — the e2e suite is part of the default gate, not opt-in. The e2e project runs serially (one fork, no file parallelism) so the bound ports never collide and a streaming close-timing regression is not masked by parallel teardown noise.

### No-egress guarantee

The e2e stub (`tests/e2e/stub-upstream.ts`) is injected as the gateway's `fetchFn` at the OpenAI SDK boundary. It returns canned chat-completion payloads and **throws on any non-stubbed URL**. If the gateway ever attempts a real upstream call during the e2e suite, the test fails immediately — there is no silent fall-through to the network.

### Self-verify recipe

Before considering work on the gateway done, run:

```bash
pnpm test:unit   # fast logic gate
pnpm test:e2e    # real-HTTP routing + streaming on all surfaces
```

To validate against a live upstream, start the gateway on a non-default port (to avoid clashing with a dev instance) and run the live suite against it, then stop the instance:

```bash
PORT=3001 pnpm dev &
E2E_BASE_URL=http://localhost:3001 pnpm test:e2e:live
# stop the PORT=3001 instance when done
```

The live suite sends `Hi` and `List all files in the current directory` to each of `POST /v1/responses`, `POST /v1/messages`, and `POST /v1/chat/completions` (non-streaming and streaming). A task is considered successful when all three endpoints respond successfully to both prompts.

### Nightly live-e2e CI job

`.github/workflows/live-e2e.yml` runs the live matrix on a schedule against a **built** gateway (`pnpm build && node dist/server.js`) on `PORT=3001`, polling `/healthz` before the matrix runs and tearing the gateway down in an `if: always()` step. It is a **release-confidence signal, not a merge gate** — the per-PR `ci.yml` remains the merge gate. It also fires on pushes/PRs scoped to the workflow, the live-suite paths, and the `e2e-verify.sh` helper, plus `workflow_dispatch` for manual runs.

**Graceful degradation (two legs):** the leg is chosen at runtime by whether the `E2E_LIVE_API_KEY` secret is present.

- **Leg A (live)** — `E2E_LIVE_API_KEY` present: the gateway points at the real upstream LLM and the live matrix exercises real translation/streaming end to end.
- **Leg B (stubbed)** — `E2E_LIVE_API_KEY` absent: a tiny standalone stub upstream (`.github/live-e2e/stub-upstream.mjs`) serves canned OpenAI payloads, and the live matrix still runs and proves boot/bind/serve + a genuine 2×3 round-trip with no live LLM.

The job **never fails solely because the key is absent** — Leg B is a valid green outcome.

| Secret | Required? | Notes |
| --- | --- | --- |
| `E2E_LIVE_API_KEY` | Optional (gates Leg A vs Leg B) | Real upstream LLM API key. Absent → Leg B (stubbed). |
| `E2E_LIVE_BASE_URL` | Required for Leg A | Real upstream base URL (e.g. `https://provider.example/v1`). |
| `E2E_MODEL` | Optional (defaults to `glm-5.1`) | Model name to send. Set to a model the live key can serve. |
| `E2E_AUTH` | Optional | Gateway auth token — only if the CI gateway runs with auth enabled. The nightly boots **without** auth by default, so the vitest live tests and `e2e-verify.sh` succeed without it. |
