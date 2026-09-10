# copilot-proxy-websocket-hardening Specification

## Purpose
Enforce WebSocket frame size limits, structured error logging in the registry persistence layer, and `maxInflightPerConnection` enforcement in request dispatch for the Copilot proxy.

## ADDED Requirements

### Requirement: Gateway SHALL enforce a maximum WebSocket payload size
The gateway SHALL configure a `maxPayload` byte limit on the `@fastify/websocket` plugin's `WebSocket.Server` so that oversized frames are rejected by the `ws` library before the `message` event fires. The limit SHALL be configurable via `copilot_proxy_max_payload_bytes` with a default of 1,048,576 bytes (1 MiB). The `maxPayload` is set at the plugin level and applies to all WebSocket routes. Operators adding a second WebSocket route with different size needs MUST revisit the `maxPayload` value.

#### Scenario: Oversized frame rejected by ws library
- **WHEN** a connected extension sends a WebSocket frame whose declared payload length exceeds `maxPayload`
- **THEN** the `ws` library SHALL close the socket with an error before the `message` event fires
- **AND** the gateway SHALL NOT allocate memory for or attempt to parse the oversized payload

#### Scenario: Normal-sized protocol frame accepted
- **WHEN** a connected extension sends a WebSocket frame whose payload length is within `maxPayload`
- **THEN** the gateway SHALL accept the frame, fire the `message` event, and process the frame normally

#### Scenario: Custom maxPayload via configuration
- **WHEN** the operator sets `COPILOT_PROXY_MAX_PAYLOAD_BYTES=524288` (512 KiB)
- **THEN** the gateway SHALL enforce a 524288-byte maximum on WebSocket frames
- **AND** frames exceeding this limit SHALL be rejected

### Requirement: Registry SHALL use structured logging for persistence errors
The `CopilotProxyConnectionRegistry` SHALL accept an optional `FastifyBaseLogger` in its constructor options and SHALL use `logger.error(...)` (structured, redaction-compliant) for error logging in `persistRegistration` and `persistDisconnect` catch blocks. When no logger is provided, the registry SHALL fall back to `console.error`.

#### Scenario: Persistence error logged via Fastify logger
- **WHEN** the registry is constructed with a logger and `persistRegistration` catches a database error
- **THEN** the registry SHALL call `logger.error` with structured fields (model ID or connection ID, error message)
- **AND** the log entry SHALL be JSON-structured and subject to the Fastify redaction policy

#### Scenario: Persistence error logged via console.error fallback
- **WHEN** the registry is constructed without a logger and `persistRegistration` catches a database error
- **THEN** the registry SHALL call `console.error` with the error message as a fallback
- **AND** no `TypeError` SHALL be thrown due to a missing logger

#### Scenario: Disconnect persistence error logged via Fastify logger
- **WHEN** the registry is constructed with a logger and `persistDisconnect` catches a database error
- **THEN** the registry SHALL call `logger.error` with structured fields (connection ID, error message)

### Requirement: dispatchRequest SHALL enforce maxInflightPerConnection
The `CopilotProxyConnectionRegistry` constructor SHALL accept a `maxInflightPerConnection?: number` option (default: 4) and SHALL store it for use in dispatch enforcement. The `dispatchRequest` method SHALL reject dispatch to a connection whose `inFlight` count is at or above `maxInflightPerConnection`. The `selectConnectionForModel` method SHALL exclude connections at their in-flight cap from the candidate list. The caller (`src/routes/copilot-proxy-adapter.ts:dispatchCopilotProxyRequest`) already returns HTTP 503 when `dispatchRequest` returns `undefined` — no caller change is required.

#### Scenario: Dispatch rejected when connection at capacity
- **WHEN** the only healthy connection capable of serving a model has `inFlight >= maxInflightPerConnection`
- **THEN** `dispatchRequest` SHALL return `undefined`
- **AND** the calling route SHALL return HTTP 503

#### Scenario: Dispatch routes to alternative connection when primary is saturated
- **WHEN** two healthy connections can serve a model, and the least-loaded one has `inFlight >= maxInflightPerConnection`
- **THEN** `selectConnectionForModel` SHALL exclude the saturated connection
- **AND** `dispatchRequest` SHALL route the request to the other capable connection

#### Scenario: Dispatch succeeds under capacity
- **WHEN** a healthy connection capable of serving a model has `inFlight < maxInflightPerConnection`
- **THEN** `dispatchRequest` SHALL dispatch the request to that connection
- **AND** `inFlight` SHALL be incremented

#### Scenario: All capable connections saturated
- **WHEN** all healthy connections capable of serving a model have `inFlight >= maxInflightPerConnection`
- **THEN** `selectConnectionForModel` SHALL return `undefined`
- **AND** `dispatchRequest` SHALL return `undefined`

### Requirement: maxPayload SHALL be configurable
The `CopilotProxyConfig` interface SHALL include a `maxPayloadBytes` field with a default value of 1,048,576. The value SHALL be wired from the `copilot_proxy_max_payload_bytes` environment/config option to the `@fastify/websocket` plugin registration.

#### Scenario: Default maxPayloadBytes applied
- **WHEN** the operator does not set `COPILOT_PROXY_MAX_PAYLOAD_BYTES`
- **THEN** the `CopilotProxyConfig.maxPayloadBytes` SHALL be 1,048,576

#### Scenario: maxPayloadBytes propagated to websocket plugin
- **WHEN** the gateway starts with `copilot_proxy_enabled=true`
- **THEN** the `@fastify/websocket` plugin SHALL be registered with `options.maxPayload` set to `copilotProxyConfig.maxPayloadBytes`
