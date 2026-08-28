import * as vscode from "vscode";
import type {
  CopilotProxyModel,
  CopilotProxyRegisterMessage,
  CopilotProxyStatusUpdateMessage,
} from "@llm-gateway/shared";

import { getChangedSettings, isExtensionConfigComplete, loadExtensionConfig, type ExtensionConfig } from "./config.js";
import { CopilotBridge } from "./copilot-bridge.js";
import { ExtensionLogger } from "./logger.js";
import { StatusBarController } from "./status-bar.js";
import { CopilotProxyWebSocketClient } from "./ws-client.js";
import { GatewayImportProvider, IMPORT_VENDOR } from "./import-provider.js";
import { ImportDiscoveryManager } from "./import-discovery.js";
import type { GatewayImportModelInfo } from "./import-provider.js";

interface RuntimeState {
  logger: ExtensionLogger;
  statusBar: StatusBarController;
  client?: CopilotProxyWebSocketClient;
  config?: ExtensionConfig;
  importProvider?: GatewayImportProvider;
  importDiscovery?: ImportDiscoveryManager;
  importProviderDisposable?: vscode.Disposable;
  disposables: vscode.Disposable[];
}

let runtime: RuntimeState | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("LLM Gateway Copilot Proxy");
  const logger = new ExtensionLogger(output);
  const statusBar = new StatusBarController();
  const disposables: vscode.Disposable[] = [];

  const reconnectCommand = vscode.commands.registerCommand(
    "llmGatewayCopilotProxy.reconnect",
    () => {
      logger.info("Reconnect command invoked.");
      startProxy(logger, statusBar);
    },
  );
  const showOutputCommand = vscode.commands.registerCommand(
    "llmGatewayCopilotProxy.showOutput",
    () => {
      logger.show();
    },
  );

  disposables.push(reconnectCommand, showOutputCommand, statusBar, logger);
  context.subscriptions.push(...disposables);
  runtime = { logger, statusBar, disposables };

  // Register configuration change listener
  const configChangeListener = vscode.workspace.onDidChangeConfiguration(() => {
    if (!runtime) {
      return;
    }
    const oldConfig = runtime.config;
    if (!oldConfig) {
      return;
    }
    const newConfig = loadExtensionConfig();
    const changes = getChangedSettings(oldConfig, newConfig);

    if (changes.changedKeys.length > 0) {
      logger.info(`Configuration changed: ${changes.changedKeys.join(", ")}.`);

      // Update logLevel immediately without reconnect
      if (changes.changedKeys.includes("logLevel")) {
        logger.setLevel(newConfig.logLevel);
      }

      // Reconnect if required settings changed
      if (changes.requiresReconnect) {
        logger.info("Reconnecting due to configuration change.");
        startProxy(logger, statusBar);
      }
    }
  });
  disposables.push(configChangeListener);

  logger.info("Extension activated.");
  startProxy(logger, statusBar);
}

export function deactivate(): void {
  runtime?.logger.info("Extension deactivated.");
  runtime?.client?.disconnect();
  runtime?.importDiscovery?.stop();
  runtime?.importProviderDisposable?.dispose();
  for (const disposable of runtime?.disposables ?? []) {
    disposable.dispose();
  }
  runtime = undefined;
}

function startProxy(logger: ExtensionLogger, statusBar: StatusBarController): void {
  const config = loadExtensionConfig();
  logger.setLevel(config.logLevel);
  logger.info(
    `Loaded proxy configuration: gatewayUrl=${config.gatewayUrl || "<missing>"}, proxyToken=${
      config.proxyToken ? "configured" : "<missing>"
    }, enableGatewayAuth=${config.enableGatewayAuth}, modelPrefix=${config.modelPrefix}, reconnectInitialDelayMs=${config.reconnectInitialDelayMs}, reconnectMaxDelayMs=${config.reconnectMaxDelayMs}, logLevel=${config.logLevel}.`,
  );

  // Store config for change detection
  if (runtime) {
    runtime.config = config;
  }

  if (!isExtensionConfigComplete(config)) {
    const missing = [
      config.gatewayUrl ? undefined : "gatewayUrl",
      config.modelPrefix ? undefined : "modelPrefix",
      !config.enableGatewayAuth || config.proxyToken ? undefined : "proxyToken",
      !config.importEnabled || config.importGatewayUrl ? undefined : "importGatewayUrl",
      !config.importEnabled || config.importAuthToken ? undefined : "importAuthToken",
    ].filter((value): value is string => value !== undefined);
    statusBar.setStatus("disconnected");
    logger.warn(
      `Proxy connection not started because required configuration is missing: ${missing.join(", ")}.`,
    );
    return;
  }

  statusBar.setStatus("retrying");
  logger.info(`Proxy runtime configured for ${config.gatewayUrl}`);
  if (!runtime) {
    return;
  }

  // --- Import path ---
  startImportPath(config, logger, statusBar);

  // --- Export path ---
  if (runtime.client) {
    logger.info("Replacing existing gateway WebSocket client before reconnecting.");
    runtime.client.disconnect();
  }
  const bridge = new CopilotBridge(config.modelPrefix, logger);
  let lastCopilotStatus: "connected" | "disconnected" | undefined;
  let lastModelCount: number | undefined;

  const updateAvailabilityStatus = (models: readonly CopilotProxyModel[], source: string) => {
    const copilotStatus = models.length > 0 ? "connected" : "disconnected";
    statusBar.setStatus(models.length > 0 ? "connected" : "copilot-unavailable");
    if (lastCopilotStatus !== copilotStatus || lastModelCount !== models.length) {
      logger.info(
        `${source}: Copilot availability is ${copilotStatus}; models=${models.length}.`,
      );
      lastCopilotStatus = copilotStatus;
      lastModelCount = models.length;
    }
    return copilotStatus;
  };

  const buildRegistration = async (): Promise<CopilotProxyRegisterMessage> => {
    const models = await bridge.discoverModels({ reason: "registration" });
    const copilotStatus = updateAvailabilityStatus(models, "Registration");
    logger.debug(`Registration model IDs: ${models.map((model) => model.id).join(", ") || "none"}.`);

    const registration: CopilotProxyRegisterMessage = {
      type: "register",
      extension_version: "0.1.0",
      copilot_status: copilotStatus,
      models,
    };
    return models.length > 0
      ? registration
      : { ...registration, status_message: "No Copilot language models are available." };
  };
  const buildStatusUpdate = async (): Promise<CopilotProxyStatusUpdateMessage> => {
    const models = await bridge.discoverModels({ reason: "status update", log: false });
    const copilotStatus = updateAvailabilityStatus(models, "Status update");
    logger.debug(`Status update model IDs: ${models.map((model) => model.id).join(", ") || "none"}.`);

    const status: CopilotProxyStatusUpdateMessage = {
      type: "status_update",
      copilot_status: copilotStatus,
      available_models: models,
    };
    return models.length > 0
      ? status
      : { ...status, status_message: "No Copilot language models are available." };
  };
  runtime.client = new CopilotProxyWebSocketClient({
    config,
    logger,
    statusBar,
    registrationProvider: buildRegistration,
    statusProvider: buildStatusUpdate,
    requestHandler: (message, send) => bridge.executeRequest(message, send),
    cancelHandler: (id) => bridge.cancel(id),
    onPolicyViolation: (reason) => {
      vscode.window.showErrorMessage(
        `LLM Gateway: The model prefix "${config.modelPrefix}" is not allowed by the gateway. ` +
        `Update the extension's "llmGatewayCopilotProxy.modelPrefix" setting to use an allowed prefix, ` +
        `or add "${config.modelPrefix}" to the gateway's \`copilot_proxy_allowed_prefixes\` list in gateway.yaml. ` +
        (reason ? `Gateway reason: ${reason}` : "").trim(),
      );
    },
  });
  runtime.client.connect();
}

function startImportPath(
  config: ExtensionConfig,
  logger: ExtensionLogger,
  statusBar: StatusBarController,
): void {
  if (!runtime) {
    return;
  }

  // Clean up previous import path resources
  runtime.importDiscovery?.stop();
  runtime.importProviderDisposable?.dispose();

  if (!config.importEnabled) {
    statusBar.setImportStatus("disabled");
    logger.info("Import path is disabled.");
    return;
  }

  if (!config.importAuthToken) {
    statusBar.setImportStatus("error");
    vscode.window.showErrorMessage(
      'LLM Gateway: Reverse-import is enabled but "llmGatewayCopilotProxy.importAuthToken" is not set. ' +
      "Discovery and registration will not be attempted.",
    );
    logger.warn("Import path not started: missing importAuthToken.");
    return;
  }

  logger.info(
    `Import path enabled: gatewayUrl=${config.importGatewayUrl}, discoveryIntervalMs=${config.importDiscoveryIntervalMs}.`,
  );

  const provider = new GatewayImportProvider({
    gatewayBaseUrl: config.importGatewayUrl,
    authToken: config.importAuthToken,
    logger,
  });
  runtime.importProvider = provider;

  runtime.importProviderDisposable = vscode.lm.registerLanguageModelChatProvider(
    IMPORT_VENDOR,
    provider,
  );
  logger.info(`Registered language model chat provider for vendor "${IMPORT_VENDOR}".`);

  const discoveryManager = new ImportDiscoveryManager({
    gatewayBaseUrl: config.importGatewayUrl,
    authToken: config.importAuthToken,
    exportPrefixes: config.importModelFilter.length > 0 ? config.importModelFilter : [config.modelPrefix],
    discoveryIntervalMs: config.importDiscoveryIntervalMs,
    reconnectInitialDelayMs: config.importReconnectInitialDelayMs,
    reconnectMaxDelayMs: config.importReconnectMaxDelayMs,
    logger,
    onChange: (models: GatewayImportModelInfo[]) => {
      logger.info(`Import model list changed: ${models.length} model(s).`);
      provider.updateModels(models);
      statusBar.setImportStatus(models.length > 0 ? "connected" : "disconnected");
    },
    onError: (error: Error) => {
      logger.warn(`Import discovery error: ${error.message}.`);
      statusBar.setImportStatus("error");
    },
  });
  runtime.importDiscovery = discoveryManager;

  // start() schedules its own bounded-backoff retries on discovery failure.
  // This catch only covers unexpected errors outside the normal poll path.
  discoveryManager.start().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Import discovery failed to start: ${message}.`);
    statusBar.setImportStatus("disconnected");
  });
}
