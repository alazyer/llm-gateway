## Context

The `gateway-auth-hardening` capability has declared the right *contract* since the `gateway-security-health` / `robustness-hardening` era: constant-time token comparison, per-IP rate limiting on data endpoints when auth is enabled, and a bounded `CopilotProxyTokenStore`. The `incoming-auth` capability declares auth validation SHALL apply to all data endpoints. The defect is purely in the wiring: nothing connects these contracts to live traffic. The comparison is a direct `!==` (`src/auth.ts:104`, `src/workspace/auth.ts:125`); the data routes register no rate-limit hook; the token store issues without a cap (`src/copilot-proxy/auth.ts` `issueToken`); and the admin routes are open by default with no body validation (`src/app.ts:86-89`, `src/routes/admin.ts:121`). Four spec behaviors are unenforced. This design closes exactly those gaps and no more.

## Decisions

### D1. Constant-time compare: `crypto.timingSafeEqual` with a length guard

**Decision:** Replace both `providedToken !== <expected>` comparisons with a constant-time comparison using `crypto.timingSafeEqual`, in `src/auth.ts` (`registerAuthHook`) and `src/workspace/auth.ts` (the `options.gatewayAuthToken` fallback). Because `crypto.timingSafeEqual(a, b)` throws a `RangeError` when `a.length !== b.length`, and because that throw would itself leak the expected token's length via timing/error behavior, the comparison SHALL first check `providedToken.length === expected.length` and return 401 immediately on a length mismatch (the length of the configured token is not a sensitive value — only its bytes are). When lengths are equal, compare `Buffer.from(providedToken)` and `Buffer.from(expected)` via `timingSafeEqual`.

A single shared helper (e.g. `isTokenValid(provided, expected): boolean` in a new `src/auth-compare.ts` or inline in `src/auth.ts`, re-exported for the workspace path) avoids duplicating the guard logic across both modules. The helper:
```
function constantTimeEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
```

**Coverage of both extraction paths.** Both `x-api-key` and `Authorization: Bearer` flow through the single `extractAuthToken(request)` / `providedToken` value in each module (`src/auth.ts:36-71`, `src/workspace/auth.ts` equivalent). Replacing the one `providedToken !== expected` comparison in each module therefore covers both header paths — no separate per-header compare is needed. Pinned by the "Both `x-api-key` and `Authorization: Bearer` extraction paths covered" scenario.

**Trade-off:** the length-precheck is not strictly constant-time over length, but token length is not a secret (the configured gateway token's length is fixed per deployment and not a meaningful disclosure surface). The byte-level comparison — the actual secret — is constant-time. Rejected: hashing both sides and comparing hashes would also be constant-time but adds a `createHash` per request; `timingSafeEqual` is the direct primitive the spec already names. Rejected: `providedToken.length !== expected.length && false` style "trick" comparisons — obscure and unnecessary; the explicit guard reads cleanly.

### D2. Per-IP rate limiting: reuse the `ai-chat.ts` sliding-window pattern as an `onRequest` hook

**Decision:** Add an in-memory sliding-window limiter keyed on `request.ip`, reusing the exact pattern proven in `src/routes/ai-chat.ts:275-292` (`Map<string, number[]>` of request timestamps, filtered to the window, counted against the cap, `Retry-After` computed from the oldest in-window timestamp). Extract it into a small reusable module (e.g. `src/rate-limit.ts` exposing `createIpRateLimiter({ windowMs, maxRequests })` returning `{ check(ip): { limited, retryAfterSeconds } }`) so both `ai-chat.ts` (optional future dedup) and the data routes share it; the Planner picks whether to refactor `ai-chat.ts` onto the shared helper or leave it. The normative requirement is the sliding-window semantics keyed on `request.ip`, not the file location.

The limiter is applied as a Fastify `onRequest` hook scoped to the five data routes (`/responses`, `/v1/responses`, `/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`). It is registered only when `gatewayAuthToken` is configured — matching the existing spec scenario "Rate limit configured but auth disabled — no limiting" (when auth is disabled, no limiter is registered, and a startup warning is logged if `rate_limit_rpm` was set without auth). Defaults: `rate_limit_rpm = 60`, window = 60s (so 60 req / 60s / IP). A `0` or unset `rate_limit_rpm` disables limiting regardless of auth.

**Placement: `onRequest`, before body parsing.** Fastify's lifecycle order is `onRequest` → `preParsing` → `preValidation` → `preHandler` → handler. The body-size limit is enforced at the instance level via `bodyLimit` (`app.ts:53`), which Fastify applies during `preParsing`/body reading — i.e. strictly after `onRequest`. So the rate-limit hook runs before the body is read; a rate-limited request never pays body-parsing cost, and there is no ordering coupling with `request-guardrails`. This is why `request-guardrails` needs no spec change.

**429 + `Retry-After`.** On limit, return HTTP 429 with a `Retry-After` header (seconds, derived from the oldest in-window timestamp, matching `ai-chat.ts`'s `retryAfterSeconds` computation). The body uses the gateway's standard auth-error shape.

**Copilot-proxy path is out of scope.** The `/ws/copilot-proxy` WebSocket route is governed by its own `copilot_proxy_max_inflight_per_connection` inflight limit (`config.ts:86`) and is not an HTTP POST data route. It is explicitly out of scope (Non-goals). The proxy-token *issuance* route `POST /api/proxy-token` is bounded by the `CopilotProxyTokenStore` cap (D3), not by the per-IP limiter — it is not in the five-route list.

**Trade-off:** in-memory per-process limiting is not shared across instances. Acceptable: the gateway is single-process, and this matches the existing `ai-chat.ts` limiter's deployment posture. Pinned as in-memory in the spec. Rejected: adding `@fastify/rate-limit` + Redis — a new dependency and ops surface the audit did not call for, and inconsistent with the existing pattern. Rejected: a fixed-window counter — a sliding window is strictly more correct and the pattern already exists.

### D3. CopilotProxyTokenStore cap: configurable `maxTokens`, default 10,000, checked after pruning

**Decision:** Widen `CopilotProxyTokenStoreOptions` (`src/copilot-proxy/auth.ts:24`) with `maxTokens: number` (default 10,000). In `issueToken`, after `this.pruneExpired(now)` (already called first, `auth.ts:42`), check `this.tokens.size >= this.maxTokens`; if at cap, return `undefined` instead of issuing. `POST /api/proxy-token` (`src/app.ts:152`) checks the return: `undefined` → HTTP 429 with a `Retry-After`-style error body; a token → HTTP 201 (unchanged).

`issueToken`'s current signature returns `CopilotProxyToken` (non-nullable). Widening the return to `CopilotProxyToken | undefined` is the minimal change; the one caller (`app.ts:152`) already exists and is updated. `validateToken` is unchanged (validation is not bounded by the cap).

**Trade-off:** returning `undefined` is a sentinel, not a thrown error. Throwing would let the route's existing error handler render 429, but the store is a pure data structure with no HTTP knowledge; a sentinel keeps it HTTP-agnostic and testable without a Fastify context. The caller maps the sentinel to 429. Pinned by the "Token issuance when at cap → `issueToken()` returns `undefined` and `/api/proxy-token` returns 429" scenario. Rejected: a separate `canIssueToken()` pre-check — race-prone and two-step; the single atomic `issueToken` check-after-prune is correct.

### D4. Admin routes: fail-closed (require auth even when no gateway token is configured)

**Decision:** The `/admin/*` mutation routes (`src/routes/admin.ts`, registered unconditionally via `app.register(adminRoutes, { config })` in `app.ts`) SHALL require auth regardless of whether `gateway_auth_token` is configured. Concretely: register an admin-auth guard (an `onRequest` hook scoped to `/admin/*`) that rejects any admin mutation request unless the caller presents the configured gateway auth token. **When no gateway token is configured, all admin mutations are rejected (401/403)** — fail-closed. This is the inverse of the data-endpoint posture, where auth remains optional-by-default for backward compat (`incoming-auth`'s existing "Auth disabled — no validation" scenario is preserved for data endpoints only).

This treats admin as the privileged surface it is: model/chain/config mutation can reconfigure the gateway (upstream URLs, API keys, chain fallback order), so default-open is a privilege-escalation risk. The existing self-gating on `/api/proxy-token` and `/api/channels` (they already return 403 when `gatewayAuthToken` is unset, `app.ts:144` / `app.ts:165`) is the precedent for fail-closed on privileged endpoints; this extends the same posture to `/admin/*`.

**Backward-compat trade-off:** a deployment that runs with no `gateway_auth_token` and relies on the `/admin/*` routes being open (e.g. a local dev gateway behind no auth) will see admin mutations return 401 after this change. This is the intended security fix, not a regression: such a deployment should set a token or accept that admin is locked down. Documented in the proposal Impact and pinned by the "Admin mutation requires auth even when no gateway token is configured" scenario. The data endpoints' default-open posture is unchanged — only admin is fail-closed.

**Rejected alternative — default-open with a startup warning:** the audit offered "document the accepted default-open posture with a startup warning." Rejected because admin mutation is a privileged, reconfigurable surface (it can change upstream URLs and API keys), not a passive data surface; the blast radius of an open admin route is much higher than an open data route. A startup warning does not mitigate active exploitation. Fail-closed is the right call and is recorded as a decision.

### D5. Admin body validation: Zod on the five mutation bodies

**Decision:** Add Zod schemas to `src/routes/admin.ts` for the five mutation bodies currently cast directly (`admin.ts:376` `CreateModelBody`, `:430` `UpdateModelBody`, `:622` `CreateChainBody`, `:714` `UpdateChainBody`, `:893` `PatchGatewayConfigBody`), consistent with `src/routes/admin-workspaces.ts` (which validates every body with Zod, e.g. `createWorkspaceSchema` at `admin-workspaces.ts:17`). Replace each `request.body as X` with `schema.parse(request.body)` (or `safeParse` returning 400 on failure), reusing the existing `RouteError(400, ...)` shape already used elsewhere in the routes for validation failures.

This is the secondary mitigation target called out in the audit: once admin is fail-closed (D4), the lack of body validation becomes the remaining injection surface (e.g. a caller with a valid token sending malformed `base_url` / `api_key_env` values that reach `db/repository.ts` unvalidated). Zod validation closes that. Pinned by the "Admin mutation bodies validated by Zod" scenario.

**Trade-off:** this is a behavior change — malformed admin bodies that previously silently propagated now return 400. That is the correct hardening; no legitimate admin client sends unshaped bodies. Rejected: leaving admin unvalidated and relying only on D4 — fail-closed stops unauthenticated access but not malformed-input attacks from a valid-token holder.

## Layer 2 grill resolutions (Q1–Q6)

All six recommendations from the coordinator's spec-coherence grill are accepted; artifacts updated accordingly.

### Q1 — Admin guard covers GET reads, not only mutations → widen to all `/admin/*`

**Decision:** (a) all `/admin/*` routes require auth, reads included. The six GET reads in `src/routes/admin.ts` (`GET /admin/models` `:349`, `/admin/models/:name` `:358`, `/admin/chains` `:579`, `/admin/chains/:name` `:595`, `/admin/status` `:822`, `/admin/database` `:858`) surface privileged info (model names, chain topology, upstream-URL fragments, gateway/DB state); exempting GET reads would be fiddlier (method-discriminating hook) and easier to bypass. The `onRequest` hook cannot distinguish method anyway — it hits both. The `incoming-auth` requirement text and scenarios are widened from "mutation routes" to "all `/admin/*`" (including a GET-reads-included scenario). No separate per-method logic.

### Q2 — Admin fail-closed status code: 401 when no token configured, 403 when token configured but wrong → pinned

**Decision:** 401 when no gateway auth token is configured (authenticate; none configured); 403 when a token IS configured but the caller's token is missing/non-matching (forbidden). This matches HTTP semantics (401 = authenticate, 403 = authenticated-but-not-allowed) and reconciles the two existing precedents: `sendAuthError` returns 401 (`src/auth.ts:75`) on the data-route path; `/api/proxy-token` (`app.ts:144`) and `/api/channels` (`app.ts:165`) self-gates return 403. The `incoming-auth` requirement text and a dedicated scenario now pin both branches explicitly, replacing the ambiguous "401/403."

### Q3 — Rate-limit hook placement: path-guarded global hook → pinned (plugin-ownership constraint)

**Decision:** pin the **path-guarded global `app.addHook("onRequest", ...)`** in `src/app.ts`, not a per-route option. Reason: the five data routes are defined inside the `responsesRoutes` plugin (`app.register(responsesRoutes, routeOptions)`, `app.ts:209`), which owns its own route definitions — a per-route `onRequest` option would require editing inside `routes/responses.ts` (the plugin's interior), expanding the blast radius and coupling the limiter to the plugin's route table. A global hook with an internal five-route (or non-skipped-URL + POST) gate covers all five from `app.ts` with the minimal diff. This removes open-question (b) — the choice is now made and pinned in the `gateway-auth-hardening` requirement text.

### Q4 — Rate-limit gate shape: `isAuthSkippedPath` URL gate + POST-method → pinned

**Decision:** method-first gate — the limiter applies to a request only when the URL is not in `isAuthSkippedPath` (`src/auth.ts:4-22`, the existing single source of truth for the skipped discovery set: `/healthz`, `/models`, `/v1/models`, `/models/:model`, `/ws/copilot-proxy`) AND the method is POST (or the request matches one of the five explicit data routes). Reusing `isAuthSkippedPath` keeps a single source of truth for the discovery-exempt set rather than duplicating the list into the limiter; the POST-method check is added because `isAuthSkippedPath` is URL-only and does not discriminate method. The `gateway-auth-hardening` requirement text now states this gate shape explicitly (replacing the open question). This does NOT couple the limiter to the auth module's token logic — only to the pure-URL helper.

### Q5 — `/api/proxy-token` cap `Retry-After` → required, fixed short value (`1`)

**Decision:** `Retry-After` IS required on the `/api/proxy-token` 429, set to a short fixed value (`Retry-After: 1`). The cap is global (not per-IP), so there is no oldest-in-window timestamp to derive from; a fixed short value gives a retrying client a back-off signal so it does not hot-loop, and gives parity with the data-route 429 shape (which also carries `Retry-After`). The cap scenario in `gateway-auth-hardening` now pins `Retry-After: 1` and the error body explicitly.

### Q6 — `maxTokens` config plumbing: add `copilot_proxy_max_tokens` env var, default 10,000 → pinned

**Decision:** add a `copilot_proxy_max_tokens` environment/config field with `z.coerce.number().int().positive().default(10_000)` in `src/config.ts`, parity with `copilot_proxy_max_inflight_per_connection` (`config.ts:86`, same env-binding pattern). The cap then flows `config.copilotProxy.maxTokens` → `new CopilotProxyTokenStore({ tokenTtlSeconds, maxTokens })` in `app.ts`. Without this, the "configurable" cap is effectively hard-coded in code and not operator-tunable; the env var makes it genuinely configurable. The `gateway-auth-hardening` requirement text now names the env field; `tasks.md` §3.2 / §2.4 updated to add it.

## Risks & Edge Cases

- **Length-guard leak.** The `a.length !== b.length` early return is not constant-time over length. Mitigated by D1: token length is not a sensitive value (fixed per deployment); only the byte comparison — the actual secret — is constant-time. The spec pins the guard explicitly so the Coder does not attempt a "clever" constant-time length compare (which is unnecessary and error-prone).
- **Limiter memory growth.** The `Map<string, number[]>` keyed on `request.ip` grows with distinct IPs. Under a spoofed-IP or botnet scenario this is unbounded, same as the existing `ai-chat.ts` limiter (keyed on `userId`). Mitigation: the window filter discards old timestamps on each check, and a periodic sweep (or a max-map-size eviction) can be added if telemetry shows growth — but for parity with the existing limiter, the spec pins the sliding-window semantics and does not mandate an eviction policy here (noted as a follow-up, not a blocker).
- **Rate-limit hook registered only when auth enabled.** If an operator sets `rate_limit_rpm` but forgets `gateway_auth_token_env`, the limiter is silently inactive (per the existing spec scenario). Mitigated by the startup warning pinned in the "Rate limit configured but auth disabled — no limiting" scenario.
- **Admin fail-closed breaks tokenless deployments.** Highest-compat risk: deployments relying on open `/admin/*` break. This is intended (security fix); documented in Impact and design D4. No migration shim — set a gateway token.
- **`issueToken` return-type widening.** Returning `undefined` changes the contract for the one caller. The caller (`app.ts:152`) is updated in the same change; no other callers exist (`validateToken` is separate). Test covers the 429 path.
- **Zod on admin bodies rejects previously-accepted malformed input.** Intended; documented in D5. The schemas mirror the existing TypeScript `*Body` interfaces, so well-formed callers are unaffected.

## Sequencing for the Planner

1. `constantTimeEquals` helper + `src/auth.ts` + `src/workspace/auth.ts` replacements — foundation, no callers change behavior beyond the compare.
2. `CopilotProxyTokenStore` `maxTokens` option + cap check in `issueToken`; `src/app.ts` `/api/proxy-token` 429 on `undefined` — self-contained.
3. `src/rate-limit.ts` shared sliding-window limiter; register the `onRequest` hook on the five data routes in `src/app.ts` (gated on `gatewayAuthToken`, with the startup warning).
4. Admin fail-closed guard (`onRequest` for `/admin/*`) in `src/app.ts`; Zod schemas for the five admin mutation bodies in `src/routes/admin.ts`.
5. Tests for each scenario below.
