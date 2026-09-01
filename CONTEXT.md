# llm-gateway

A Fastify gateway that lets clients call `/responses`-style, OpenAI `/v1/chat/completions`, or Anthropic `/v1/messages` APIs while the upstream model provider only speaks `/chat/completions` (today). It also exposes model discovery, a sessioned web chat API, and optional Copilot proxy/admin APIs.

## Language

### Wire surfaces

**Surface**:
One of the distinct client-facing wire protocols the gateway exposes. Today there are three inference surfaces — Responses (`/responses`), Chat Completions (`/v1/chat/completions`), and Anthropic Messages (`/v1/messages`) — plus a degenerate count-tokens surface (`/v1/messages/count_tokens`) that makes no upstream call.
_Avoid_: endpoint, route (a route is a URL path; a surface is a wire protocol spanning one or more routes)

**Upstream surface**:
The wire protocol a given upstream model speaks natively. Today every model's upstream surface is Chat Completions; future models may speak Responses or Anthropic Messages natively. An upstream surface is a property of a model, not of the gateway.
_Avoid_: provider, backend

**Canonical surface (the pivot)**:
Chat Completions — the internal wire shape the gateway uses as its hub. The Copilot-proxy branch and the chain branch both take a Chat Completions request as input (they speak pivot on the way in); all translator output for Responses and Anthropic surfaces is translated *from* Chat Completions *to* the requesting surface. The direct-model branch may bypass the pivot when the gateway surface equals the model's upstream surface (no translation needed).
_Avoid_: internal format, hub format, intermediate representation (use "canonical surface" or "the pivot" — the pivot is a specific surface, not a generic abstraction)

### Structure

**Request pipeline**:
The module (proposed) that owns the shared control flow across the three inference surfaces: parse → resolve target (copilot-proxy / chain / direct-model) → capability gating → translate request to canonical / pass through → invoke the backend transport → translate response from canonical / pass through → stream/non-stream mode with SSE framing + disconnect wiring → `sendRouteError(format)` catch. Today this skeleton is inlined, near-identically, in three handlers; the pipeline deepens it behind a small `Surface` strategy interface.
_Avoid_: router, dispatcher, handler (a handler is a route's entry point; the pipeline is the shared body the handlers delegate to)
