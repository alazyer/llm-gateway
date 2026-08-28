## Context

The VS Code extension (`packages/vscode-extension`) currently connects to the gateway over a WebSocket at `/ws/copilot-proxy` and *exports* GitHub Copilot language models so external clients can use them through the gateway's HTTP endpoints. The gateway (`src/`) has a `CopilotProxyConnectionRegistry` that tracks extension connections and routes prefixed model requests to them.

The reverse direction — bringing gateway-hosted models *into* Copilot Chat — does not exist. VS Code provides `vscode.lm.registerLanguageModelChatProvider` (stable in `@types/vscode@1.125.0`) which lets an extension supply custom language models that appear in the Copilot Chat model picker. The API docstring requires declaring the provider via the `languageModelChatProviders` contribution point in `package.json`. The gateway already has HTTP endpoints (`/v1/chat/completions`, `/v1/models`) and model configuration/discovery, so it can serve as the upstream for these imported models.

See `proposal.md` for motivation.

## Goals / Non-Goals

**Goals:**
- Let users select and use gateway-hosted models from GitHub Copilot Chat in VS Code.
- Reuse the gateway's existing model routing and Chat Completions transport rather than building a new inference path.
- Keep the reverse-import path fully independent of the existing export path so both can run concurrently.
- Support streaming and tool calls (full round-trip) for imported models.

**Non-Goals:**
- Replacing or modifying the existing Copilot proxy export path.
- Supporting non-Chat-Completions upstream providers for imported models (the gateway already abstracts this).
- Persisting imported-model registrations in the gateway database (import is a client-side concern; the gateway just serves its existing endpoints).
- Image/multimodal input in the first iteration (image parts are rejected with a clear error).
- Multiple concurrent gateway instances in one VS Code window (the `llm-gateway` vendor is globally unique).

## Decisions

### Decision 1: HTTP-based discovery and completion instead of WebSocket

The reverse-import path uses plain HTTP requests to the gateway rather than a new WebSocket protocol.

**Rationale:** The extension is a client of the gateway here — it makes request/response calls that map naturally to HTTP. The existing WebSocket protocol exists because the *export* path requires the gateway to push requests to the extension (server-initiated), which HTTP cannot do. The import path is always extension-initiated, so HTTP is simpler and reuses the gateway's existing endpoint machinery.

**Alternatives considered:**
- *Reuse the WebSocket protocol with new frame types:* Adds bidirectional complexity for a fundamentally unidirectional client→gateway flow. Rejected.
- *New WebSocket endpoint:* Same objection; HTTP is sufficient.

### Decision 2: Reuse the existing `POST /v1/chat/completions` endpoint for completions

The extension forwards Copilot Chat requests to the existing `POST /v1/chat/completions` endpoint with `stream=true`, translating between VS Code language model types and OpenAI Chat Completions types. No new completion endpoint is built.

**Rationale:** The gateway already implements model routing, capability gating, streaming, tool-call translation, and error normalization for `/v1/chat/completions`. Reusing it avoids duplicating that logic and automatically supports all gateway-configured upstream models and chains. The endpoint is already auth-protected.

**Alternatives considered:**
- *New dedicated `/v1/copilot-import/completions` endpoint:* Would duplicate routing/translation logic with no behavioral difference. Rejected.

### Decision 3: New dedicated discovery endpoint `GET /v1/copilot-import/models`

A small new endpoint returns the model list filtered for import: only `status: "active"` models, excluding export-prefixed models, applying any import filter. The endpoint is auth-protected (unlike the existing `/v1/models` which is in `SKIP_AUTH_URLS`).

**Rationale:** The gateway's existing `GET /v1/models` includes copilot-proxy-exported models and is unauthenticated. Reusing it would require changing its auth behavior (a breaking change) or accepting unauthenticated discovery. A dedicated endpoint gives a clean, filtered, auth-protected response tailored to the extension.

**Alternatives considered:**
- *Reuse `/v1/models` with a query param:* Changes the existing endpoint's contract and auth behavior. Rejected.
- *Reuse `/v1/models` unauthenticated and filter client-side:* Leaks export-prefixed model IDs and risks accidental circular registration. Rejected for safety.

### Decision 4: Use `vscode.lm.registerLanguageModelChatProvider` (stable API)

The extension registers a `LanguageModelChatProvider` for the `llm-gateway` vendor via `vscode.lm.registerLanguageModelChatProvider`, declared in the `languageModelChatProviders` contribution point in `package.json`.

**Rationale:** This is the VS Code API surface that makes custom models appear in Copilot Chat. The API is stable in `@types/vscode@1.125.0` (present in the stable `vscode.lm` namespace, not behind a proposed-API gate). The extension's `engines.vscode` should be bumped to the version where this API is stable, avoiding the `enabledApiProposals` complexity and the Marketplace-publishing blocker.

**Alternatives considered:**
- *Use `enabledApiProposals: ["chatModelProvider"]` on `^1.101.0`:* The API name and contribution point in the installed types (`registerLanguageModelChatProvider` / `languageModelChatProviders`) don't match this proposal name. The API appears stable in 1.125.0, so bumping the engine version is cleaner. Rejected.
- *Use `vscode.chat.createChatParticipant` instead:* Creates a chat participant, not a selectable language model — different UX. Rejected.

### Decision 5: Fixed vendor `llm-gateway`, single-instance limitation

The provider is registered under the vendor `llm-gateway`, which VS Code requires to be globally unique. Only one gateway instance per VS Code window is supported.

**Rationale:** Multiple gateway instances in one VS Code window is an edge case. A fixed vendor keeps the implementation simple. If multi-instance support is needed later, the vendor can be made configurable.

### Decision 6: Extension-side model filtering to prevent circular routing

The extension SHALL skip any model whose id starts with a configured export prefix (e.g., `copilot-`) even if the gateway discovery endpoint fails to filter it. This is defense-in-depth alongside the gateway-side exclusion.

**Rationale:** If a circular model were registered, a request would loop: Copilot Chat → extension → gateway → extension → Copilot. Double filtering (gateway-side and extension-side) makes this impossible. Only export-prefixed models are excluded; chain models (`chain-*`) are not, since chains are a gateway-side composition issue, not an extension concern.

### Decision 7: Separate extension configuration section for reverse-import

New settings under `llmGatewayCopilotProxy.import.*` (gateway URL, auth token, model filter, enable flag, discovery interval) keep reverse-import configuration independent from export configuration.

**Rationale:** The two paths connect to the same gateway but with different auth (gateway token vs proxy token), different endpoints (HTTP vs WebSocket), and independent enable/disable. Sharing config would create confusing coupling.

### Decision 8: Message handling maps as-is to user/assistant roles

The provider receives `LanguageModelChatRequestMessage[]` where `role` is only `User` or `Assistant` (no `System` or `Developer` in `LanguageModelChatMessageRole`). The extension maps messages as-is to Chat Completions `user`/`assistant` roles.

**Rationale:** Copilot Chat already flattens system/developer prompts into User messages before they reach the provider. This mirrors the existing export-path approach in `copilot-bridge.ts`. No special `modelOptions` inspection is needed.

### Decision 9: Image input rejected in the first iteration

Requests containing `LanguageModelDataPart` image parts are rejected with a `LanguageModelError`. The discovery endpoint sets `imageInput: false` for all models.

**Rationale:** Image support is a non-goal. Rejecting explicitly is safer than silently stripping or forwarding garbage. Copilot Chat should not offer image input when `imageInput: false`, but the rejection handles edge cases (e.g., pasted screenshots).

### Decision 10: Full tool-call round-trip

The provider translates `LanguageModelToolResultPart` in incoming messages to Chat Completions `tool`-role messages with `tool_call_id`, and emits `LanguageModelToolCallPart` from gateway tool-call deltas. Both directions are supported.

**Rationale:** The export path already handles this translation in `copilot-bridge.ts`. Shipping half-baked tool support (outbound only) would confuse users who see tool calls but can't complete multi-turn workflows.

### Decision 11: `provideTokenCount` returns a rough estimate

The provider implements `provideTokenCount` with `Math.ceil(text.length / 4)` — no gateway call.

**Rationale:** `provideTokenCount` is required by the interface. Copilot Chat uses it for context-window hints, not billing. A rough estimate avoids adding a gateway endpoint and a network round-trip.

### Decision 12: Re-discovery via polling + `onDidChangeLanguageModelChatInformation`

The extension polls the discovery endpoint on a configurable interval (default 60s). When the model list changes, it fires `onDidChangeLanguageModelChatInformation` so Copilot Chat refreshes its model picker immediately. No provider disposal/re-registration is needed on every poll.

**Rationale:** The gateway can't push model-list changes to the extension over HTTP, so polling is required. The change event is the VS Code-native way to signal updates, giving immediate UI refresh without waiting for the next poll.

### Decision 13: Combined status bar item

A single status bar item reflects the combined state of both export and import paths.

**Rationale:** Two items would clutter the status bar. The combined status shows "Gateway Connected" when both are healthy, distinguishes which path is active when only one is enabled, and shows an error state with a tooltip identifying which path is affected.

### Decision 14: Shared gateway auth token

The extension uses the same `gatewayAuthToken` (from `Authorization: Bearer` header) that all gateway HTTP clients use. No new token type or scope is introduced.

**Rationale:** The import path is just another HTTP client of the gateway. The proxy token is specifically for the export WebSocket path with different semantics (short-lived, gateway-issued). If a scoped token is needed later, it can be introduced without breaking the extension.

## Risks / Trade-offs

- **Minimum VS Code version bump** → Bumping `engines.vscode` to the stabilization version of `registerLanguageModelChatProvider` may exclude users on older VS Code versions. Mitigation: the extension already requires a recent version (1.101.0); the bump is modest and the feature is new.
- **Circular routing** → A model exported from Copilot could be re-imported, causing infinite loops. Mitigation: gateway-side exclusion of export-prefixed models from discovery, plus extension-side prefix filter (Decision 6).
- **Model list staleness** → If the gateway model list changes, Copilot Chat may show stale models until the next poll or change event. Mitigation: periodic re-discovery (default 60s) with `onDidChangeLanguageModelChatInformation` for immediate refresh, plus a manual refresh command.
- **Token count inaccuracy** → The rough estimate may mislead Copilot Chat's context-window management. Mitigation: documented as imprecise; can be improved with a gateway token-count endpoint later.
- **Tool-call translation gaps** → VS Code's `LanguageModelToolCallPart` and OpenAI tool-call deltas have slightly different shapes. Mitigation: reuse the existing `stream-adapter.ts` and `copilot-bridge.ts` patterns in reverse; add tests for round-trip tool conversations.
- **Single-instance limitation** → Only one gateway instance per VS Code window. Mitigation: documented; vendor can be made configurable if real demand emerges.

## Migration Plan

This is a purely additive feature. No existing behavior changes.

- **Deploy gateway first:** The new discovery endpoint and config can be deployed without affecting existing clients.
- **Deploy extension VSIX:** Users install the updated extension (which requires the bumped VS Code version) and configure the new import settings. No migration of existing config is needed.
- **Rollback:** Disable the import feature via extension config (or do not install the VSIX). Gateway-side, the new endpoint can be feature-flagged via `copilot_import_enabled` config and is inert if unused.

## Open Questions

- What is the exact VS Code version where `registerLanguageModelChatProvider` became stable? **Assumption:** it is stable by 1.125.0 (present in stable types); confirm during implementation by checking VS Code release notes and bumping `engines.vscode` to that version. This is deferrable — it doesn't change the specs, approach, or task breakdown.
