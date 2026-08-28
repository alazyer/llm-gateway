## 1. Shared Protocol Types

- [x] 1.1 Add `CopilotImportModel` type (id, name, supports_streaming, supports_tools, max_input_tokens, input_modalities) to `packages/shared/src/protocol.ts` and verify `pnpm run typecheck` passes for the shared package
- [x] 1.2 Add `CopilotImportDiscoveryResponse` type wrapping a `models: CopilotImportModel[]` array and verify it is exported from `packages/shared/src/index.ts`

## 2. Gateway Configuration

- [x] 2.1 Add `copilot_import_enabled` (boolean, default false) and `copilot_import_model_filter` (include/exclude patterns) to the Zod config schema in `src/config.ts` and verify the config test for default values passes
- [x] 2.2 Add `CopilotImportConfig` interface and wire it into `AppConfig` and the config loader in `src/config.ts`; verify `pnpm test` for config passes

## 3. Gateway Discovery Endpoint

- [x] 3.1 Create `src/copilot-import/routes.ts` with a `GET /v1/copilot-import/models` handler that returns only `status: "active"` models, excluding export-prefixed models and applying the import filter; verify a unit test returns the expected JSON shape
- [x] 3.2 Ensure the discovery handler is auth-protected (NOT added to `SKIP_AUTH_URLS` in `src/auth.ts`) and verify a test confirms HTTP 401 is returned without a valid token
- [x] 3.3 Register the discovery route in `src/app.ts` behind the `copilot_import_enabled` flag and verify the app starts without errors

## 4. Extension Configuration

- [x] 4.1 Add `importEnabled`, `importGatewayUrl`, `importAuthToken`, `importModelFilter`, and `importDiscoveryIntervalMs` to `ExtensionConfig` in `packages/vscode-extension/src/config.ts` and verify the config test covers the new fields
- [x] 4.2 Add the new settings to `contributes.configuration` in `packages/vscode-extension/package.json` and verify the package JSON is valid

## 5. Extension API Proposal and Packaging

- [x] 5.1 Add the `languageModelChatProviders` contribution point to `contributes` in `packages/vscode-extension/package.json` declaring the `llm-gateway` vendor provider and verify the package JSON is valid
- [x] 5.2 Bump `engines.vscode` in `packages/vscode-extension/package.json` to the version where `registerLanguageModelChatProvider` is stable (confirm via VS Code release notes; `@types/vscode` is 1.125.0) and verify the extension builds with `pnpm run build`
- [x] 5.3 Verify `pnpm run package` produces a VSIX that includes the new provider files

## 6. Extension Language Model Provider

- [x] 6.1 Create `packages/vscode-extension/src/import-provider.ts` implementing `vscode.LanguageModelChatProvider` that forwards requests to `POST /v1/chat/completions` with the gateway auth token and verify a unit test mocks the HTTP call and asserts the request body shape and Authorization header
- [x] 6.2 Implement SSE stream parsing that converts Chat Completions chunks into `LanguageModelTextPart` response parts emitted via the progress callback and verify a unit test with a mocked SSE stream produces expected text parts
- [x] 6.3 Implement tool-call delta parsing that converts Chat Completions tool-call chunks into `LanguageModelToolCallPart` response parts and verify a unit test with a mocked tool-call stream produces expected tool parts
- [x] 6.4 Implement inbound tool-result translation that converts `LanguageModelToolResultPart` in incoming messages to Chat Completions `tool`-role messages with `tool_call_id` and verify a unit test confirms the round-trip mapping
- [x] 6.5 Implement cancellation handling that aborts the gateway HTTP request when the VS Code cancellation token fires and verify a unit test confirms the abort signal is triggered
- [x] 6.6 Implement image-input rejection: reject requests containing `LanguageModelDataPart` image parts with a `LanguageModelError` and verify a unit test confirms the error is thrown and no HTTP call is made
- [x] 6.7 Implement `provideTokenCount` returning `Math.ceil(text.length / 4)` without a network call and verify a unit test confirms the estimate is returned

## 7. Extension Discovery and Registration

- [x] 7.1 Create `packages/vscode-extension/src/import-discovery.ts` that calls `GET /v1/copilot-import/models` with the auth token and returns the model list; verify a unit test mocks fetch and asserts the Authorization header is sent
- [x] 7.2 Add extension-side filtering that skips any model whose id starts with a configured export prefix and verify a unit test confirms export-prefixed models are excluded
- [x] 7.3 Register the provider via `vscode.lm.registerLanguageModelChatProvider("llm-gateway", provider)` in `extension.ts` and verify a unit test confirms the registration call is made with correct vendor
- [x] 7.4 Map discovered gateway models to `LanguageModelChatInformation` (id, name, family from model name, version constant, maxInputTokens, maxOutputTokens default, capabilities with `toolCalling` and `imageInput: false`) and verify a unit test confirms the mapping shape
- [x] 7.5 Implement periodic re-discovery (configurable interval, default 60s) that fires `onDidChangeLanguageModelChatInformation` when the model list changes and verify a unit test confirms the event fires on change and does not fire when the list is unchanged

## 8. Extension Status and Error Handling

- [x] 8.1 Refactor `StatusBarController` to reflect a combined export+import status (connected, import-connected, disconnected, gateway-error with path-specific tooltip) and verify a unit test covers each combined status transition
- [x] 8.2 Handle gateway-unreachable at activation with bounded backoff retry and verify a unit test confirms retry is scheduled and no models are registered on failure
- [x] 8.3 Translate gateway HTTP errors into `LanguageModelError` (NotAvailable for 404/model errors, InternalError for upstream failures) and verify a unit test confirms the correct error type and message for each case
- [x] 8.4 Surface missing-auth-token configuration error in the VS Code UI and verify a unit test confirms no discovery or registration is attempted

## 9. Integration and Validation

- [x] 9.1 Run `pnpm test` across all packages and verify no regressions in existing export-path tests
- [x] 9.2 Run `pnpm run typecheck` across all packages and verify no type errors
- [x] 9.3 Run `openspec validate copilot-import-external-llm` and verify the change passes validation

## 10. Context Window Data Source

Tasks 1.1 and 3.1 declared `max_input_tokens` on the shared type and discovery
shape, but the gateway never populated it — no per-model field existed, so every
imported model silently fell back to the extension's hardcoded 8192. This section
wires the data source end-to-end.

- [x] 10.1 Add a nullable `max_input_tokens` column to the `models` table (migration 008) and register it in `src/db/migrations/all.ts`
- [x] 10.2 Add `maxInputTokens: number | null` to `GatewayModelConfig` (`src/config.ts`) and `max_input_tokens` to `ModelRow` (`src/db/types.ts`)
- [x] 10.3 Accept `max_input_tokens` in the YAML model schema and map it through `normalizeModelEntry`; verify a config test confirms it flows into `GatewayModelConfig` (null when omitted)
- [x] 10.4 Persist `max_input_tokens` through `insertModel`, the admin create/update schemas and handlers, `seedFromConfig`, and `mapDbModelToGatewayModel`; surface it in `AdminModelDetail`
- [x] 10.5 Populate `max_input_tokens` in `toImportModel` (`src/copilot-import/routes.ts`) only when known (omit when null); verify a discovery test asserts the field is present when set and absent when null
- [x] 10.6 Verify the full round-trip live: `PUT /admin/models/:name {max_input_tokens}` → `GET /v1/copilot-import/models` emits it for that model and omits it for others
