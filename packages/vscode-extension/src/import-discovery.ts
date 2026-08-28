import type { CopilotImportDiscoveryResponse, CopilotImportModel } from "@llm-gateway/shared";

import type { ExtensionLogger } from "./logger.js";
import { type GatewayImportModelInfo, toImportModelInfo } from "./import-provider.js";

export interface ImportDiscoveryOptions {
  gatewayBaseUrl: string;
  authToken: string;
  logger: ExtensionLogger;
  fetchFn?: typeof fetch;
}

export interface ImportDiscoveryResult {
  models: GatewayImportModelInfo[];
}

export function filterExportPrefixed(
  models: GatewayImportModelInfo[],
  exportPrefixes: readonly string[],
): GatewayImportModelInfo[] {
  return models.filter(
    (model) => !exportPrefixes.some((prefix) => model.id.startsWith(prefix)),
  );
}

export async function discoverImportModels(
  options: ImportDiscoveryOptions,
): Promise<ImportDiscoveryResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const url = `${options.gatewayBaseUrl}/v1/copilot-import/models`;

  options.logger.debug(`Fetching import models from ${url}.`);

  const response = await fetchFn(url, {
    headers: {
      Authorization: `Bearer ${options.authToken}`,
    },
  });

  if (!response.ok) {
    throw new Error(
      `Import discovery failed: HTTP ${response.status} ${response.statusText}`,
    );
  }

  const data = (await response.json()) as CopilotImportDiscoveryResponse;
  const models = (data.models ?? []).map((m: CopilotImportModel) =>
    toImportModelInfo(m),
  );

  options.logger.info(`Discovered ${models.length} importable gateway model(s).`);
  options.logger.debug(
    `Discovered import model IDs: ${models.map((m) => m.id).join(", ") || "none"}.`,
  );

  return { models };
}

export interface ImportDiscoveryManagerOptions {
  gatewayBaseUrl: string;
  authToken: string;
  exportPrefixes: readonly string[];
  discoveryIntervalMs: number;
  reconnectInitialDelayMs: number;
  reconnectMaxDelayMs: number;
  logger: ExtensionLogger;
  fetchFn?: typeof fetch;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  onChange: (models: GatewayImportModelInfo[]) => void;
  onError?: (error: Error) => void;
}

export class ImportDiscoveryManager {
  private interval: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private currentModels: GatewayImportModelInfo[] = [];
  private readonly fetchFn: typeof fetch;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;
  private reconnectDelayMs: number;
  private running = false;
  private firstPollDone = false;

  public constructor(private readonly options: ImportDiscoveryManagerOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
    this.setIntervalFn = options.setIntervalFn ?? setInterval;
    this.clearIntervalFn = options.clearIntervalFn ?? clearInterval;
    this.reconnectDelayMs = options.reconnectInitialDelayMs;
  }

  public async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    // Set up the periodic interval immediately so that re-discovery continues
    // even when the initial poll fails. The interval polls are skipped while a
    // backoff retry is pending to avoid overlapping attempts.
    this.interval = this.setIntervalFn(
      () => void this.tick(),
      this.options.discoveryIntervalMs,
    );
    await this.tick();
  }

  /**
   * Trigger an immediate discovery poll outside the regular interval
   * (e.g. for a manual refresh command). Skipped if a backoff retry is pending.
   */
  public pollNow(): Promise<void> {
    return this.tick();
  }

  public stop(): void {
    this.running = false;
    if (this.interval) {
      this.clearIntervalFn(this.interval);
      this.interval = undefined;
    }
    if (this.reconnectTimer) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  public getModels(): GatewayImportModelInfo[] {
    return this.currentModels;
  }

  private async tick(): Promise<void> {
    // Skip periodic polls while a backoff retry is already scheduled.
    if (this.reconnectTimer) {
      return;
    }
    await this.poll();
  }

  private async poll(): Promise<void> {
    try {
      const result = await discoverImportModels({
        gatewayBaseUrl: this.options.gatewayBaseUrl,
        authToken: this.options.authToken,
        logger: this.options.logger,
        fetchFn: this.fetchFn,
      });

      const filtered = filterExportPrefixed(
        result.models,
        this.options.exportPrefixes,
      );

      const changed = !this.firstPollDone || this.hasModelListChanged(filtered);
      this.currentModels = filtered;
      this.firstPollDone = true;

      // Discovery succeeded; reset the backoff delay.
      this.reconnectDelayMs = this.options.reconnectInitialDelayMs;

      if (changed) {
        this.options.onChange(filtered);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger.warn(`Import discovery poll failed: ${message}`);
      this.options.onError?.(error instanceof Error ? error : new Error(message));
      this.scheduleBackoff();
    }
  }

  private scheduleBackoff(): void {
    // Already retrying; let the pending timer drive the next attempt.
    if (this.reconnectTimer) {
      return;
    }
    const delay = this.reconnectDelayMs;
    this.options.logger.info(
      `Retrying import discovery in ${delay}ms with bounded backoff.`,
    );
    this.reconnectDelayMs = Math.min(
      this.reconnectDelayMs * 2,
      this.options.reconnectMaxDelayMs,
    );
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = undefined;
      return this.poll();
    }, delay);
  }

  private hasModelListChanged(
    newModels: GatewayImportModelInfo[],
  ): boolean {
    if (this.currentModels.length !== newModels.length) {
      return true;
    }
    const oldIds = new Set(this.currentModels.map((m) => m.id));
    for (const model of newModels) {
      if (!oldIds.has(model.id)) {
        return true;
      }
    }
    return false;
  }
}
