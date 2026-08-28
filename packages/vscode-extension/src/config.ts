import * as vscode from "vscode";
import { normalizeLogLevel, type LogLevel } from "./logger.js";

export interface ExtensionConfig {
  gatewayUrl: string;
  proxyToken: string;
  enableGatewayAuth: boolean;
  modelPrefix: string;
  reconnectInitialDelayMs: number;
  reconnectMaxDelayMs: number;
  logLevel: LogLevel;
  // Import path config
  importEnabled: boolean;
  importGatewayUrl: string;
  importAuthToken: string;
  importModelFilter: string[];
  importDiscoveryIntervalMs: number;
  importReconnectInitialDelayMs: number;
  importReconnectMaxDelayMs: number;
}

const CONFIG_SECTION = "llmGatewayCopilotProxy";

function readNumber(
  config: vscode.WorkspaceConfiguration,
  key: string,
  fallback: number,
): number {
  const value = config.get<number>(key, fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function loadExtensionConfig(): ExtensionConfig {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);

  return {
    gatewayUrl: config.get<string>("gatewayUrl", "").trim(),
    proxyToken: config.get<string>("proxyToken", "").trim(),
    enableGatewayAuth: config.get<boolean>("enableGatewayAuth", true),
    modelPrefix: config.get<string>("modelPrefix", "copilot-").trim(),
    reconnectInitialDelayMs: readNumber(config, "reconnectInitialDelayMs", 1000),
    reconnectMaxDelayMs: readNumber(config, "reconnectMaxDelayMs", 30000),
    logLevel: normalizeLogLevel(config.get<string>("logLevel", "info")),
    importEnabled: config.get<boolean>("importEnabled", false),
    importGatewayUrl: config.get<string>("importGatewayUrl", "").trim(),
    importAuthToken: config.get<string>("importAuthToken", "").trim(),
    importModelFilter: config.get<string[]>("importModelFilter", []),
    importDiscoveryIntervalMs: readNumber(config, "importDiscoveryIntervalMs", 60000),
    importReconnectInitialDelayMs: readNumber(config, "importReconnectInitialDelayMs", 1000),
    importReconnectMaxDelayMs: readNumber(config, "importReconnectMaxDelayMs", 30000),
  };
}

export function isExtensionConfigComplete(config: ExtensionConfig): boolean {
  const exportComplete =
    config.gatewayUrl.length > 0 &&
    config.modelPrefix.length > 0 &&
    (!config.enableGatewayAuth || config.proxyToken.length > 0);

  const importComplete =
    !config.importEnabled ||
    (config.importGatewayUrl.length > 0 && config.importAuthToken.length > 0);

  return exportComplete && importComplete;
}

const RECONNECT_REQUIRED_KEYS = new Set([
  "gatewayUrl",
  "proxyToken",
  "enableGatewayAuth",
  "modelPrefix",
  "importEnabled",
  "importGatewayUrl",
  "importAuthToken",
  "importModelFilter",
  "importDiscoveryIntervalMs",
  "importReconnectInitialDelayMs",
  "importReconnectMaxDelayMs",
]);

export function getChangedSettings(
  oldConfig: ExtensionConfig,
  newConfig: ExtensionConfig,
): { changedKeys: string[]; requiresReconnect: boolean } {
  const allKeys: (keyof ExtensionConfig)[] = [
    "gatewayUrl",
    "proxyToken",
    "enableGatewayAuth",
    "modelPrefix",
    "reconnectInitialDelayMs",
    "reconnectMaxDelayMs",
    "logLevel",
    "importEnabled",
    "importGatewayUrl",
    "importAuthToken",
    "importModelFilter",
    "importDiscoveryIntervalMs",
    "importReconnectInitialDelayMs",
    "importReconnectMaxDelayMs",
  ];

  const changedKeys: string[] = [];

  for (const key of allKeys) {
    const oldValue = oldConfig[key];
    const newValue = newConfig[key];
    if (Array.isArray(oldValue) && Array.isArray(newValue)) {
      if (
        oldValue.length !== newValue.length ||
        oldValue.some((v, i) => v !== newValue[i])
      ) {
        changedKeys.push(key);
      }
    } else if (oldValue !== newValue) {
      changedKeys.push(key);
    }
  }

  const requiresReconnect = changedKeys.some((key) => RECONNECT_REQUIRED_KEYS.has(key));

  return { changedKeys, requiresReconnect };
}
