## Why

The VS Code extension currently only exports GitHub Copilot language models to the gateway so they can be used from outside VS Code. Users who have self-hosted or third-party LLMs already registered in the gateway cannot use those models from within GitHub Copilot Chat. This forces a split experience: Copilot Chat is limited to Copilot-backed models, while gateway models are only reachable from external clients. Bringing gateway models into Copilot Chat unifies the model surface and lets teams standardize on a single gateway for both directions.

## What Changes

- Add a new VS Code extension capability that registers gateway-hosted models as VS Code language models using the `vscode.lm.registerChatModelProvider` API, making them selectable in GitHub Copilot Chat.
- Add a gateway-side endpoint (HTTP and/or WebSocket) that the extension queries to discover available gateway models and streams completions back to the extension for forwarding to Copilot Chat.
- Add a new shared protocol for the extension to request model completions from the gateway (request/response streaming), separate from the existing Copilot-export WebSocket protocol.
- Add configuration in the extension for the gateway base URL, auth token, and model filter (which gateway models to expose in Copilot Chat).
- Add gateway configuration for the reverse-import feature: enabling it, model filtering, and auth requirements.
- The existing Copilot-export path remains unchanged and can run alongside the new import path.

## Capabilities

### New Capabilities
- `copilot-import-external-llm`: VS Code extension and gateway behavior for discovering gateway-hosted models and serving them as VS Code language models available in GitHub Copilot Chat.

### Modified Capabilities
<!-- No existing capability requirements change. The import path is additive and independent of the existing export path. -->

## Impact

- **VS Code extension** (`packages/vscode-extension`): New activation path, language model provider registration, gateway model discovery client, streaming completion adapter, and new configuration settings.
- **Gateway** (`src`): New HTTP endpoint(s) for model discovery and streaming completions served to the extension; new configuration section.
- **Shared protocol** (`packages/shared`): New message types for reverse-direction model discovery and completion streaming.
- **VS Code engine requirement**: `vscode.lm.registerChatModelProvider` is a proposed API; the extension will need `enabledApiProposals` including `chatModelProvider` (or the stable equivalent once available), which affects Marketplace publishing until the API stabilizes.
- **Auth**: The extension will authenticate to the gateway using existing gateway auth tokens; no new auth scheme is introduced.
