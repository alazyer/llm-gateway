# Tasks

## 1. Add `maxPayloadBytes` to config

- [x] 1.1 Add `maxPayloadBytes: number` to `CopilotProxyConfig` in `src/config.ts`; set default to `1_048_576` in `DEFAULT_COPILOT_PROXY_CONFIG`; add `copilot_proxy_max_payload_bytes` to the YAML config schema with default `1_048_576`; wire it in the config parser; verify `pnpm typecheck`
- [x] 1.2 Wire `maxPayloadBytes` through `src/runtime-config.ts` into the `CopilotProxyConfig` passed to `registerCopilotProxyWebsocket`; verify `pnpm typecheck`

## 2. Set `maxPayload` on the `@fastify/websocket` plugin

- [x] 2.1 In `src/app.ts`, change `void app.register(websocket)` to `void app.register(websocket, { options: { maxPayload: copilotProxyConfig.maxPayloadBytes } })`; verify `pnpm typecheck`
- [x] 2.2 Verify the plugin options type accepts `options.maxPayload` (it should — `WebSocketServerOptions` extends `WebSocket.ServerOptions`); verify `pnpm typecheck`

## 3. Inject logger into `CopilotProxyConnectionRegistry`

- [x] 3.1 In `src/copilot-proxy/registry.ts`, add `logger?: FastifyBaseLogger` to the constructor options interface; store it as `this.logger`; import `FastifyBaseLogger` from `fastify`; verify `pnpm typecheck`
- [x] 3.2 In `persistRegistration` catch block (line 424), replace `console.error(...)` with `this.logger?.error({ modelId: model.id, error: ... }, "Failed to persist model registration")` with `console.error` fallback when `this.logger` is undefined; verify `pnpm typecheck`
- [x] 3.3 In `persistDisconnect` catch block (line 463), replace `console.error(...)` with `this.logger?.error({ connectionId, error: ... }, "Failed to persist disconnect")` with `console.error` fallback when `this.logger` is undefined; verify `pnpm typecheck`

## 4. Pass `app.log` to the registry constructor

- [x] 4.1 In `src/app.ts`, pass `logger: app.log` to the `CopilotProxyConnectionRegistry` constructor options; verify `pnpm typecheck`

## 5. Enforce `maxInflightPerConnection` in `dispatchRequest`

- [x] 5.1 In `src/copilot-proxy/registry.ts`, store `maxInflightPerConnection` from constructor options as `this.maxInflightPerConnection` (default 4)
- [x] 5.2 Update `selectConnectionForModel` to filter out connections where `inFlight >= maxInflightPerConnection` before sorting; verify `pnpm typecheck`
- [x] 5.3 Add a defensive check in `dispatchRequest`: after getting the connection, check `connection.inFlight >= this.maxInflightPerConnection` and return `undefined` if at cap; verify `pnpm typecheck`
- [x] 5.4 Add unit tests: dispatch succeeds under capacity; dispatch returns `undefined` when connection at capacity; dispatch routes to alternative connection when primary saturated; verify `pnpm test:unit`

## 6. Wire `maxInflightPerConnection` through the registry constructor

- [x] 6.1 In `src/copilot-proxy/registry.ts`, add `maxInflightPerConnection?: number` to the constructor options interface; store as `this.maxInflightPerConnection` with default `4`; verify `pnpm typecheck`
- [x] 6.2 In `src/app.ts`, pass `maxInflightPerConnection: copilotProxyConfig.maxInflightPerConnection` to the `CopilotProxyConnectionRegistry` constructor (it is NOT passed today — only `allowedPrefixes` is); verify `pnpm typecheck`
- [x] 6.3 Audit all `CopilotProxyConnectionRegistry` construction sites in tests — they do not need to pass `maxInflightPerConnection` (default 4 applies); verify `pnpm test:unit`

## 7. Verify and clean up

- [x] 7.1 Run `rg -n 'console\.error' src/copilot-proxy/` and confirm all remaining matches are inside the fallback branch only (not on the production path); verify `pnpm typecheck`
- [x] 7.2 Verify `pnpm test:unit` passes (all copilot-proxy tests,, registry tests, server tests)
- [x] 7.3 Verify gateway starts accessible via `PORT=3001 pnpm dev` and the three endpoints respond to `Hi` and `List all files in the current directory`
