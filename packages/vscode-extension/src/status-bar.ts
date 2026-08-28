import * as vscode from "vscode";

export type GatewayStatus =
  | "connected"
  | "disconnected"
  | "retrying"
  | "gateway-error"
  | "copilot-unavailable"
  | "import-connected"
  | "import-disconnected";

interface CombinedStatus {
  exportStatus: ExportStatus;
  importStatus: ImportStatus;
}

type ExportStatus =
  | "connected"
  | "disconnected"
  | "retrying"
  | "gateway-error"
  | "copilot-unavailable"
  | "disabled";

type ImportStatus =
  | "connected"
  | "disconnected"
  | "disabled"
  | "error";

const STATUS_TEXT: Record<GatewayStatus, string> = {
  connected: "$(check) Gateway",
  disconnected: "$(circle-slash) Gateway",
  retrying: "$(sync~spin) Gateway",
  "gateway-error": "$(warning) Gateway",
  "copilot-unavailable": "$(warning) Copilot Unavailable",
  "import-connected": "$(check) Gateway Models",
  "import-disconnected": "$(circle-slash) Gateway Models",
};

function computeCombinedStatus(
  exportStatus: ExportStatus,
  importStatus: ImportStatus,
): { status: GatewayStatus; tooltip: string } {
  if (exportStatus === "gateway-error" || importStatus === "error") {
    const parts: string[] = [];
    if (exportStatus === "gateway-error") {
      parts.push("Export path: cannot reach or authenticate with the gateway.");
    }
    if (importStatus === "error") {
      parts.push("Import path: gateway error.");
    }
    return {
      status: "gateway-error",
      tooltip: `LLM Gateway error. ${parts.join(" ")}`,
    };
  }

  const exportHealthy = exportStatus === "connected";
  const importHealthy = importStatus === "connected";
  const exportDisabled = exportStatus === "disabled" || exportStatus === "disconnected";
  const importDisabled = importStatus === "disabled" || importStatus === "disconnected";

  if (exportHealthy && importHealthy) {
    return {
      status: "connected",
      tooltip: "LLM Gateway is connected. Export and import paths are healthy.",
    };
  }

  if (exportHealthy && importDisabled) {
    return {
      status: "connected",
      tooltip: "LLM Gateway export is connected. Import path is not active.",
    };
  }

  if (importHealthy && exportDisabled) {
    return {
      status: "import-connected",
      tooltip: "Gateway models are available in Copilot Chat.",
    };
  }

  if (exportStatus === "copilot-unavailable") {
    return {
      status: "copilot-unavailable",
      tooltip: "GitHub Copilot language models are unavailable in VS Code.",
    };
  }

  if (exportStatus === "retrying") {
    return {
      status: "retrying",
      tooltip: "LLM Gateway is retrying the gateway connection.",
    };
  }

  return {
    status: "disconnected",
    tooltip: "LLM Gateway is disconnected.",
  };
}

export class StatusBarController {
  private readonly item: vscode.StatusBarItem;
  private exportStatus: ExportStatus = "disconnected";
  private importStatus: ImportStatus = "disabled";

  public constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = "llmGatewayCopilotProxy.showOutput";
    this.refresh();
    this.item.show();
  }

  public setStatus(status: GatewayStatus): void {
    this.exportStatus = mapLegacyStatus(status);
    this.refresh();
  }

  public setExportStatus(status: ExportStatus): void {
    this.exportStatus = status;
    this.refresh();
  }

  public setImportStatus(status: ImportStatus): void {
    this.importStatus = status;
    this.refresh();
  }

  public getCombinedStatus(): CombinedStatus {
    return {
      exportStatus: this.exportStatus,
      importStatus: this.importStatus,
    };
  }

  private refresh(): void {
    const { status, tooltip } = computeCombinedStatus(
      this.exportStatus,
      this.importStatus,
    );
    this.item.text = STATUS_TEXT[status];
    this.item.tooltip = tooltip;
  }

  public dispose(): void {
    this.item.dispose();
  }
}

function mapLegacyStatus(status: GatewayStatus): ExportStatus {
  switch (status) {
    case "connected":
      return "connected";
    case "disconnected":
      return "disconnected";
    case "retrying":
      return "retrying";
    case "gateway-error":
      return "gateway-error";
    case "copilot-unavailable":
      return "copilot-unavailable";
    case "import-connected":
      return "disabled";
    case "import-disconnected":
      return "disabled";
  }
}

export { type ExportStatus, type ImportStatus, computeCombinedStatus };
