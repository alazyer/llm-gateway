# Upstream HTTP Connection Pooling / Keep-Alive Agent

> **Improvement 2 (COM-781 #2) — Stage 1 (Planning).**
> Track: Light (Planner → Coder → Verifier → Integration). SDD skipped (additive
> transport optimization, no new capability / wire-protocol change).

## Status: BLOCKED on a constraint conflict (coordinator decision required)

The issue prescribes the mechanism as: *"No new runtime dependency — Node 24 ships
`undici` built-in … Use undici's `Agent` (or `ProxyAgent`) … do NOT add an
`undici`/`agentkeepalive` package to `package.json`."*

**This premise is factually wrong for the runtime in use, and was verified
empirically (Node `v24.14.0`, the `node:24-alpine` Docker target):**

- `import { Agent, ProxyAgent } from "undici"` → **`ERR_MODULE_NOT_FOUND`**. The
  `undici` package is a *transitive* dependency (of dev tooling — vite/rolldown)
  and is present in `pnpm-lock.yaml` (versions 7.29.0 / 8.9.0), but pnpm's strict
  `node_modules` does **not** hoist it, so the gateway's own source cannot resolve
  it without declaring it as a direct dependency.
- `node:undici` → `ERR_UNKNOWN_BUILTIN_MODULE`. Node does not expose `undici` as
  a built-in module specifier.
- The global `fetch` (undici-backed) does **not** expose `Agent` / `ProxyAgent` /
  `setGlobalDispatcher` / `getGlobalDispatcher` on `globalThis`, and it does
  **not** honor Node's classic `http.Agent` / `https.Agent`
  (`{ keepAlive, maxSockets }`) — those are consulted only by `node:http(s)`
  clients, not by the global undici `fetch`.

**Conclusion:** there is no way to construct an undici `Agent`/`ProxyAgent` or to
bind any keep-alive dispatcher to the SDKs' `fetch` seam **without** adding a
direct dependency (`undici`, or `agentkeepalive`). The "no new runtime
dependency" constraint and the "use undici's `Agent`" mechanism are mutually
exclusive on this runtime.

The plan below is complete and implementable **conditional on the coordinator
approving one of the resolutions in [§ Resolutions](#resolutions)**. Until then
this issue is blocked.

## Resolutions (coordinator must pick one)

1. **(Recommended) Add `undici` as a direct dependency.** It is already in the
   lockfile transitively, so `pnpm install` changes nothing on disk — only
   `package.json` gains a `"undici": "^8.9.0"` line (pin to the version already
   resolved for dev tooling, or the latest 8.x). This unlocks `Agent` /
   `ProxyAgent` / `fetch` with a `dispatcher` binding — the cleanest, lowest-risk
   path, fully behavior-preserving for streaming (undici `fetch` streams
   `ReadableStream<Uint8Array>` exactly like the global `fetch` the SDKs already
   consume). **This is the only resolution that does not risk the streaming
   path.**
2. **Use `agentkeepalive` (new dep) + a custom fetch shim over `node:https`.**
   More code (a WHATWG-`Response`-producing fetch wrapper), higher risk to the
   SSE streaming path, and still adds a dependency — strictly worse than (1).
3. **Keep `node:https` keep-alive via a hand-rolled fetch wrapper (no dep).**
   Largest surface, highest streaming risk; rejected for this track unless the
   coordinator specifically wants the no-dep-at-all trade.

This plan assumes **Resolution 1**. If the coordinator chooses (2) or (3), only
[§ Step 1 (http-agent module)](#step-1--srcupstreamhttp-agentts-new-file)
changes; the threading, precedence, config, and test steps are identical.

## Mechanism

### The existing `fetchFn` seam (unchanged)

The three native clients (`src/upstream/{chat-completions,messages,responses}-client.ts`)
accept `fetchFn?: typeof fetch` on their constructors and inject it as
`fetch: options.fetchFn` into the OpenAI / Anthropic SDK constructors:

- `src/upstream/chat-completions-client.ts:95` — `fetch: options.fetchFn`
- `src/upstream/messages-client.ts:88` — `fetch: options.fetchFn`
- `src/upstream/responses-client.ts:83` — `fetch: options.fetchFn`

The seam is threaded from `src/app.ts` `CreateAppOptions.fetchFn`
(`src/app.ts:38`) → `routeOptions.fetchFn` (`src/app.ts:503-505`) and
`aiChatRouteOptions.fetchFn` (`src/app.ts:511`) → the route plugins →
`responses.ts` `getClient` (`src/routes/responses.ts:243-245`) and
`ai-chat.ts` (`src/routes/ai-chat.ts:912-913`) → `clientOptions.fetchFn` → the
native client constructor. The client objects are cached and reused
(`src/routes/responses.ts:192` `clientCache`, keyed by
`${baseUrl}::${apiKey}::${upstreamSurface}`).

The e2e stub (`tests/e2e/stub-upstream.ts` `stubFetch`) is injected via this same
seam (`createApp({ fetchFn: stubFetch })`) and **throws on any non-stubbed URL** —
the no-egress guarantee. The stub `fetchFn` is the caller-supplied fetch; it must
win over any agent-bound fetch.

### What changes

A **single shared undici `Agent`** (or `ProxyAgent` when `upstream_proxy_url` is
set), constructed once per process, bound into a `fetch`-compatible wrapper, and
threaded through the existing `fetchFn` seam — so the e2e stub still overrides it
and the no-egress guarantee holds.

### Precedence (the hard constraint)

```
caller-supplied fetchFn (stub / tests / explicit override)
        ── wins ──▶  used verbatim, agent is never forced in
otherwise
        ──▶  agent-bound fetch (undici fetch + shared Agent/ProxyAgent)
```

The precedence is resolved at the **`app.ts` seam**, not at the client level, so
no native client or route plugin changes its `fetchFn` logic:

```ts
// src/app.ts — createApp, near where routeOptions is built (around line 492)
const upstreamFetch = options.fetchFn ?? createUpstreamFetch(config);
// ...
routeOptions.fetchFn = upstreamFetch;          // responses routes
aiChatRouteOptions.fetchFn = upstreamFetch;    // ai-chat routes
```

Because `options.fetchFn` is `undefined` in production (no caller supplies one),
`createUpstreamFetch(config)` produces the agent-bound fetch; in tests/e2e the
caller supplies `fetchFn`, so `createUpstreamFetch` is never even called — the
agent is not constructed for the stub path, and the stub's throw-on-non-stubbed-URL
contract is untouched.

> Note: the existing `app.ts:357` health-probe line
> (`const fetchToUse = options.fetchFn ?? fetch;`) is a **separate** concern
> (liveness probes, not upstream LLM calls) and is left unchanged — keep-alive
> pooling for one-shot `/models` probes is not worth the added coupling. The
> agent-bound fetch is for the upstream LLM call path only.

## Config knobs

Added to `src/config.ts`. The agent lifecycle is **process-scoped** (one agent
per process, shared across cached clients), so these knobs are
**restart-only** — they are NOT added to the `refreshGatewaySettings` reloadable
set (`src/runtime-config.ts:403-445`, the seven reloadable fields: `requestTimeoutMs`,
`maxRetries`, `circuitBreakerFailureThreshold`, `circuitBreakerCooldownMs`,
`healthProbeEnabled`, `healthProbeQuorum`, `defaultModel`). Rebuilding the agent
on a hot reload would orphan in-flight pooled connections mid-request — unsafe.
State restart-only in code comments and docs.

Environment variables (env-schema in `src/config.ts:12-33`) — consistent with the
existing `HOST`/`PORT`/`LOG_LEVEL` env style:

| Env var | Zod schema | Default | Notes |
|---|---|---|---|
| `UPSTREAM_KEEPALIVE_TIMEOUT_MS` | `z.coerce.number().int().positive()` | `1000` | undici `Agent` `keepAliveTimeout` — idle socket keep-alive duration |
| `UPSTREAM_KEEPALIVE_MAX_CONNECTIONS` | `z.coerce.number().int().positive()` | `100` | undici `Agent` `maxKeepAliveConnections` (per origin) — bounds held sockets |
| `UPSTREAM_PROXY_URL` | `z.string().trim().url().optional()` | unset | When set, a `ProxyAgent` is constructed instead of an `Agent` |

`AppConfig` additions (`src/config.ts:322-351`):

```ts
/** Idle-socket keep-alive timeout for the shared upstream undici Agent (ms, restart-only). */
upstreamKeepaliveTimeoutMs: number;
/** Max keep-alive connections per origin for the shared upstream undici Agent (restart-only). */
upstreamKeepaliveMaxConnections: number;
/** Upstream proxy URL; when set, a ProxyAgent replaces the plain Agent (restart-only). */
upstreamProxyUrl?: string;
```

Default to **always-on** (sensible defaults), not opt-in: `UPSTREAM_KEEPALIVE_TIMEOUT_MS=1000`,
`UPSTREAM_KEEPALIVE_MAX_CONNECTIONS=100`. Rationale: keep-alive is a pure
throughput/latency win with bounded resource cost (`maxConnections` caps held
sockets); there is no correctness trade, so the operator should not have to opt
in. Operators who want it off can set `UPSTREAM_KEEPALIVE_MAX_CONNECTIONS=0`
(the module then falls back to the global `fetch` — no agent). State this
trade-off in the plan.

## Implementation steps

### Step 1 — `src/upstream/http-agent.ts` (new file)

`execution_type: new_file`. Depends on: none.

Exports:

```ts
export interface UpstreamAgentConfig {
  upstreamKeepaliveTimeoutMs: number;
  upstreamKeepaliveMaxConnections: number;
  upstreamProxyUrl?: string;
}

/**
 * Build (once per process) the shared undici dispatcher: a `ProxyAgent` when
 * `upstreamProxyUrl` is set, otherwise a plain `Agent` tuned for keep-alive.
 * Returns the bound `fetch` (undici `fetch` with the dispatcher merged into
 * `init`), compatible with `typeof fetch` so it drops into the existing
 * `fetchFn` seam.
 *
 * When `upstreamKeepaliveMaxConnections <= 0`, returns the global `fetch`
 * unchanged (opt-out escape hatch — no agent, no pooling).
 */
export function createUpstreamFetch(config: UpstreamAgentConfig): typeof fetch;
```

Internals:

- `import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";` (Resolution 1).
- Construct the dispatcher **lazily once** (module-level singleton or a closure
  over a let-bound `dispatcher`), so the three cached native clients share ONE
  agent across all three surfaces' upstream calls.
- The returned wrapper: `(input, init) => undiciFetch(input, { ...init, dispatcher })`.
  Merge (do not clobber) so a caller's own `init.dispatcher` — should one ever
  appear — is respected; the agent is the default, not a force-override. (Today
  no caller passes `dispatcher`, so this is future-proofing, not load-bearing.)
- Do **not** buffer or transform the response body or the stream — return
  `undiciFetch`'s `Response` (a WHATWG `Response` with a `ReadableStream<Uint8Array>`
  body) verbatim. This is the streaming-safety guarantee: the SDKs and
  `createSseReadableStream` consume the stream exactly as they do today with the
  global `fetch`.

Injectability for tests: `createUpstreamFetch(config, deps?)` accepts an optional
`{ Agent, ProxyAgent, fetch }` dependency bag defaulting to the `undici` imports,
so unit tests can pass spies without module mocking (see Step 4).

### Step 2 — `src/config.ts` (modify)

`execution_type: modify`. Depends on: Step 1 (imports the type).

- Add the three env-schema fields to `envSchema` (`src/config.ts:12-33`) with the
  defaults above.
- Add the three fields to `AppConfig` (`src/config.ts:322-351`).
- Populate them in `loadConfig` (the function that assembles the final
  `AppConfig` — follow the existing `host`/`port`/`logLevel` env-read pattern).
- Do NOT touch `yamlGatewaySchema` / `loadYamlConfig` (these are process/env
  knobs, not gateway-config DB knobs) and do NOT touch `refreshGatewaySettings`
  (restart-only — see Config knobs).
- Update `gateway.config.example.yaml` / `.env.example` with the three new vars
  and a one-line comment each (docs sync).

### Step 3 — `src/app.ts` (modify)

`execution_type: modify`. Depends on: Step 1, Step 2.

- `import { createUpstreamFetch } from "./upstream/http-agent.js";`
- In `createApp`, before building `routeOptions` (around `src/app.ts:492`):
  `const upstreamFetch = options.fetchFn ?? createUpstreamFetch(config);`
- Replace the two `if (options.fetchFn) { ... .fetchFn = options.fetchFn; }`
  blocks (`src/app.ts:503-505` and `src/app.ts:511`) with unconditional
  `routeOptions.fetchFn = upstreamFetch;` / `aiChatRouteOptions.fetchFn = upstreamFetch;`.
  The precedence (`options.fetchFn ?? createUpstreamFetch(config)`) lives in the
  one-liner above; the route blocks become unconditional because `upstreamFetch`
  is always defined. (When `options.fetchFn` is set, `upstreamFetch === options.fetchFn`,
  so behavior is identical to today for the stub/test path.)
- Leave the health-probe line (`src/app.ts:357`) untouched.

No changes to `src/routes/responses.ts`, `src/routes/ai-chat.ts`, or the three
native clients — the existing `if (options.fetchFn) { clientOptions.fetchFn = options.fetchFn; }`
logic already threads whatever `fetchFn` it receives, which is now the
agent-bound fetch in production and the stub in tests.

### Step 4 — tests

`execution_type: new_file` + `modify`. Depends on: Step 1, Step 3.

**Unit test — `tests/upstream-http-agent.test.ts` (new file):** follow the
`tests/messages-client.test.ts` helper style (`vi.fn` spies, `jsonOk` helper).

1. **Precedence / default-on:** `createUpstreamFetch(config)` (with default
   knobs) returns a function; calling it routes through the injected `fetch`
   spy with `init.dispatcher` set to the constructed `Agent`. Assert the spy was
   called, the `dispatcher` option is present, and the `Agent` spy was
   constructed exactly once across multiple calls (shared singleton → connection
   reuse).
2. **Proxy mode:** when `upstreamProxyUrl` is set, the injected `ProxyAgent` spy
   is constructed (not `Agent`), and its instance is the `dispatcher`.
3. **Opt-out:** when `upstreamKeepaliveMaxConnections <= 0`, the returned fetch
   is the global `fetch` (identity) and no `Agent`/`ProxyAgent` is constructed.
4. **Caller override:** the precedence is asserted at the `app.ts` seam via a
   thin test that `createUpstreamFetch` is NOT called when a caller `fetchFn` is
   supplied — verified by spying on the module (or by an integration test on
   `createApp` that passes a `fetchFn` and asserts that exact function reaches
   the route options / a constructed client). Prefer the direct `createApp`
   integration assertion to mirror the real seam.

**E2E — no new e2e test; the existing suite is the gate.** The e2e stub's
no-egress throw (`tests/e2e/stub-upstream.ts:175-180`) fires unchanged because
the stub `fetchFn` wins the precedence. The existing e2e matrix
(`pnpm test:e2e`) — both prompts across all three endpoints — staying green is
the proof that (a) the stub path is unaffected and (b) streaming is not broken.

**Connection-reuse assertion:** NOT added. Deterministically asserting TCP/TLS
session reuse from a unit test requires a real server with socket introspection —
flaky and environment-coupled. Stated as an **accepted limitation**; rely on the
no-regression e2e gate + a manual `curl`/metrics observation note for the
Verifier. The `upstreamLatencyMs` histogram (`collectMetrics.upstreamLatencyMs`)
already exists and will show the TTFB improvement in production — the Verifier
can spot-check it but it is not a pass/fail gate.

## Trade-offs

- **Latency win vs. held connections.** Keep-alive reuses TLS sessions (TTFB tax
  removed on the hot path) but holds sockets open, bounded by
  `UPSTREAM_KEEPALIVE_MAX_CONNECTIONS` (default 100 per origin). For a
  multi-provider gateway this is per-origin, so the worst case is
  `100 × #distinct-baseUrls` idle sockets — acceptable and tunable.
- **Proxy mode adds `ProxyAgent` complexity.** `upstream_proxy_url` is optional;
  when set, all upstream LLM traffic egresses through the proxy. This is a new
  operational mode (e.g. corporate egress) — document it; the stub path is still
  unaffected because the stub `fetchFn` wins.
- **Restart-only knobs.** Operator cannot hot-tune keep-alive without a restart.
  Rationale: agent lifecycle is process-scoped; rebuilding mid-flight orphans
  pooled connections. The seven reloadable fields stay untouched.
- **Behavior-preserving for the stub path is the hard constraint.** The
  precedence (`caller fetchFn ?? agent fetch`) at the `app.ts` seam guarantees
  the e2e stub is never bypassed; the e2e suite is the proof.
- **Constraint conflict (the real risk).** The issue's "no new dependency" +
  "use undici's Agent" are mutually exclusive on Node 24.14. Resolution 1 (add
  `undici` as a direct dep) is the only path that does not risk streaming. See
  [§ Status](#status-blocked-on-a-constraint-conflict-coordinator-decision-required).

## Files planned

- `src/upstream/http-agent.ts` (new)
- `src/config.ts` (modify — env schema, `AppConfig`, `loadConfig`)
- `src/app.ts` (modify — `createUpstreamFetch` wiring + precedence)
- `tests/upstream-http-agent.test.ts` (new)
- `.env.example` (modify — three new vars)
- `gateway.config.example.yaml` (modify — doc comment, no schema change)
- `package.json` (modify — `"undici": "^8.9.0"` direct dep) **← blocked on coordinator approval**

## Open questions / blockers

1. **(BLOCKER)** The "no new runtime dependency" constraint is unsatisfiable
   with the prescribed undici-`Agent` mechanism on Node 24.14. Coordinator must
   approve Resolution 1 (add `undici` as a direct dep) — recommended — or choose
   Resolution 2/3. The plan is complete conditional on this decision.

## Handoff notes

- No remote push (Planner produces the plan artifact only; Coder implements in
  Stage 2 on a feature branch, e.g. `feat/upstream-connection-pooling`, off
  `develop`).
- SDD is skipped (no OpenSpec proposal/spec) per the issue — additive transport
  optimization.
- The Coder should confirm the `undici` import resolves after the
  `package.json` change (`pnpm install` then `pnpm typecheck`) before wiring
  `app.ts`.
- The Verifier should run the full matrix (`pnpm test` — unit + e2e) and the
  `PORT=3001 pnpm dev` smoke against all three endpoints with both prompts; the
  no-regression e2e gate is the primary acceptance signal.
