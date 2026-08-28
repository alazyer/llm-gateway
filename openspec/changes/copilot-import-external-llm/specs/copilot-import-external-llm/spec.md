## Purpose
Define behavior for the VS Code extension to discover gateway-hosted models and serve them as VS Code language models selectable in GitHub Copilot Chat, plus the gateway endpoint that supplies filtered model discovery to the extension.

## ADDED Requirements

### Requirement: Gateway SHALL expose an authenticated model discovery endpoint for the reverse-import path
The gateway SHALL expose an authenticated HTTP endpoint that returns only active, non-export-prefixed gateway models available for import into VS Code Copilot Chat, excluding models already served by the Copilot proxy export path to avoid circular routing.

#### Scenario: Discovery returns available gateway models
- **WHEN** the extension sends an authenticated `GET` request to the reverse-import discovery endpoint
- **THEN** the gateway SHALL return a JSON list of models including their id, name, capabilities (streaming, tools), and max input tokens where available
- **AND** the response SHALL include only models with `status: "active"`

#### Scenario: Discovery excludes Copilot-proxy-exported models
- **WHEN** the gateway has models registered through the Copilot proxy export path (prefixed with an allowed export prefix)
- **THEN** the discovery endpoint SHALL NOT include those models in the response to prevent circular routing

#### Scenario: Discovery excludes inactive models
- **WHEN** the gateway has models with `status: "inactive"` (e.g., disconnected copilot-proxy models or disabled static models)
- **THEN** the discovery endpoint SHALL NOT include those models in the response

#### Scenario: Discovery respects model filter configuration
- **WHEN** the gateway is configured with a model include or exclude filter for the reverse-import path
- **THEN** the discovery endpoint SHALL apply the filter and return only the allowed subset of models

#### Scenario: Discovery rejects unauthenticated requests
- **WHEN** a client requests the discovery endpoint without valid gateway authentication
- **THEN** the gateway SHALL return HTTP 401 and SHALL NOT return any model list

### Requirement: VS Code extension SHALL register gateway models as VS Code language models
The extension SHALL use the VS Code `registerLanguageModelChatProvider` API with the `languageModelChatProviders` contribution point to register each discovered gateway model under a fixed `llm-gateway` vendor so that it appears as a selectable model in GitHub Copilot Chat.

#### Scenario: Gateway models appear in Copilot Chat model picker
- **WHEN** the extension activates with a configured gateway URL and auth token and the gateway returns one or more models
- **THEN** the extension SHALL register each model as a VS Code language model under the `llm-gateway` vendor
- **AND** the models SHALL be selectable in the GitHub Copilot Chat model picker

#### Scenario: No gateway models available
- **WHEN** the extension activates and the gateway returns an empty model list
- **THEN** the extension SHALL register no language models and SHALL report gateway-models-unavailable status in the VS Code UI

#### Scenario: Gateway unreachable at activation
- **WHEN** the extension cannot reach the gateway discovery endpoint at activation
- **THEN** the extension SHALL register no language models, SHALL report disconnected status, and SHALL retry discovery with bounded backoff

#### Scenario: Model list changes during runtime
- **WHEN** the gateway model list changes while the extension is running
- **THEN** the extension SHALL fire `onDidChangeLanguageModelChatInformation` so that Copilot Chat reflects the current set of available gateway models without requiring a window reload

#### Scenario: Single-instance limitation
- **WHEN** the extension is already registered with the `llm-gateway` vendor and a second gateway instance attempts to register
- **THEN** the second registration SHALL fail because the vendor is globally unique
- **AND** the extension SHALL document that only one gateway instance per VS Code window is supported

### Requirement: VS Code extension SHALL forward Copilot Chat requests to the gateway
The extension SHALL translate VS Code language model chat requests from Copilot Chat into Chat Completions requests to the existing gateway `POST /v1/chat/completions` endpoint, stream the gateway response back, and adapt it into VS Code language model response parts emitted via the progress callback.

#### Scenario: Text request streamed from gateway
- **WHEN** Copilot Chat sends a text-only chat request for a gateway-registered model
- **THEN** the extension SHALL forward the request to `POST /v1/chat/completions` with the gateway auth token and SHALL stream text deltas back to Copilot Chat as `LanguageModelTextPart` response parts

#### Scenario: Tool request forwarded to gateway
- **WHEN** Copilot Chat sends a request with tools for a gateway model that supports tools
- **THEN** the extension SHALL translate the tool definitions into the Chat Completions request format and SHALL stream tool-call deltas back as `LanguageModelToolCallPart` response parts

#### Scenario: Tool result forwarded for multi-turn conversations
- **WHEN** Copilot Chat sends a message containing `LanguageModelToolResultPart` for a previously emitted tool call
- **THEN** the extension SHALL translate it to a Chat Completions `tool`-role message with the matching `tool_call_id` and SHALL forward it to the gateway

#### Scenario: Tool request for model without tool support
- **WHEN** Copilot Chat sends a request with tools for a gateway model that does not support tools
- **THEN** the extension SHALL reject the request with a `LanguageModelError` and SHALL NOT forward the request to the gateway

#### Scenario: Image input rejected
- **WHEN** Copilot Chat sends a request containing `LanguageModelDataPart` image parts
- **THEN** the extension SHALL reject the request with a `LanguageModelError` indicating image input is not supported and SHALL NOT forward the request to the gateway

#### Scenario: Gateway completion error surfaces in Copilot Chat
- **WHEN** the gateway returns an error for a forwarded completion request
- **THEN** the extension SHALL translate the gateway error into a `LanguageModelError` and surface it to Copilot Chat

#### Scenario: Cancellation propagated to gateway
- **WHEN** Copilot Chat cancels an in-flight request
- **THEN** the extension SHALL abort the gateway HTTP request and SHALL stop emitting response parts for that request

### Requirement: VS Code extension SHALL provide token count estimates
The extension SHALL implement `provideTokenCount` on the language model provider using a rough character-based estimate, without making a network call to the gateway.

#### Scenario: Token count returns estimate
- **WHEN** Copilot Chat requests a token count for a model and text
- **THEN** the extension SHALL return an estimate based on character length without calling the gateway

### Requirement: VS Code extension SHALL authenticate gateway requests using the shared gateway auth token
The extension SHALL include the configured gateway auth token in all discovery and completion requests to the gateway.

#### Scenario: Auth token sent on discovery request
- **WHEN** the extension calls the gateway discovery endpoint
- **THEN** it SHALL include the gateway auth token in the `Authorization: Bearer` header

#### Scenario: Auth token sent on completion request
- **WHEN** the extension calls the `POST /v1/chat/completions` endpoint
- **THEN** it SHALL include the gateway auth token in the `Authorization: Bearer` header

#### Scenario: Missing auth token prevents activation
- **WHEN** the extension is configured with reverse-import enabled but no gateway auth token
- **THEN** the extension SHALL NOT attempt discovery or registration and SHALL report a configuration error in the VS Code UI

### Requirement: VS Code extension SHALL surface a combined gateway status to the user
The extension SHALL show a single status bar item reflecting the combined state of both the export and import paths, so the user sees one unified gateway status rather than separate items.

#### Scenario: Both paths connected
- **WHEN** both the export and import paths are connected and healthy
- **THEN** the status bar SHALL indicate a connected gateway state

#### Scenario: Only import path connected
- **WHEN** the import path is connected with models registered but the export path is disabled or disconnected
- **THEN** the status bar SHALL indicate that gateway models are available in Copilot Chat

#### Scenario: Import path disconnected
- **WHEN** the import path cannot reach the gateway or has not yet discovered any models
- **THEN** the status bar SHALL indicate that gateway models are unavailable

#### Scenario: Either path in error
- **WHEN** either the export or import path is in an error state
- **THEN** the status bar SHALL indicate a gateway error state with a tooltip identifying which path is affected

### Requirement: Reverse-import SHALL operate independently of the existing export path
The reverse-import capability SHALL function regardless of whether the Copilot proxy export path is enabled or connected, and enabling reverse-import SHALL NOT affect export behavior.

#### Scenario: Reverse-import works without export enabled
- **WHEN** the extension is configured with reverse-import enabled and Copilot proxy export disabled
- **THEN** the extension SHALL discover and register gateway models in Copilot Chat without attempting any export WebSocket connection

#### Scenario: Reverse-import and export run concurrently
- **WHEN** the extension is configured with both reverse-import and export enabled
- **THEN** both capabilities SHALL operate side by side without interfering with each other's connections or model registrations

#### Scenario: Reverse-import does not register export-prefixed models
- **WHEN** the gateway discovery response includes a model whose id starts with a Copilot proxy export prefix
- **THEN** the extension SHALL NOT register that model in Copilot Chat to avoid routing loops
