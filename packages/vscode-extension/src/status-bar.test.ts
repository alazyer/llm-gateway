import { describe, expect, it, vi } from "vitest";

const item = {
  text: "",
  tooltip: "",
  command: "",
  show: vi.fn(),
  dispose: vi.fn(),
};

vi.mock("vscode", () => ({
  window: {
    createStatusBarItem: () => item,
  },
  StatusBarAlignment: {
    Left: 1,
  },
}));

describe("StatusBarController", () => {
  it("renders default disconnected status", async () => {
    const { StatusBarController } = await import("./status-bar.js");
    const controller = new StatusBarController();

    expect(item.text).toContain("Gateway");
    controller.setStatus("connected");
    expect(item.text).toBe("$(check) Gateway");
    expect(item.tooltip).toContain("connected");
  });

  it("reflects combined export+import connected status", async () => {
    const { StatusBarController } = await import("./status-bar.js");
    const controller = new StatusBarController();

    controller.setExportStatus("connected");
    controller.setImportStatus("connected");
    expect(item.text).toBe("$(check) Gateway");
    expect(item.tooltip).toContain("Export and import paths are healthy");
  });

  it("shows import-connected when only import is active", async () => {
    const { StatusBarController } = await import("./status-bar.js");
    const controller = new StatusBarController();

    controller.setExportStatus("disabled");
    controller.setImportStatus("connected");
    expect(item.text).toBe("$(check) Gateway Models");
    expect(item.tooltip).toContain("available in Copilot Chat");
  });

  it("shows disconnected when import is disconnected", async () => {
    const { StatusBarController } = await import("./status-bar.js");
    const controller = new StatusBarController();

    controller.setExportStatus("disabled");
    controller.setImportStatus("disconnected");
    expect(item.text).toContain("Gateway");
  });

  it("shows error state when export path errors", async () => {
    const { StatusBarController } = await import("./status-bar.js");
    const controller = new StatusBarController();

    controller.setExportStatus("gateway-error");
    controller.setImportStatus("connected");
    expect(item.text).toBe("$(warning) Gateway");
    expect(item.tooltip).toContain("Export path");
  });

  it("shows error state when import path errors", async () => {
    const { StatusBarController } = await import("./status-bar.js");
    const controller = new StatusBarController();

    controller.setExportStatus("connected");
    controller.setImportStatus("error");
    expect(item.text).toBe("$(warning) Gateway");
    expect(item.tooltip).toContain("Import path");
  });

  it("shows error state with both paths in error tooltip", async () => {
    const { StatusBarController } = await import("./status-bar.js");
    const controller = new StatusBarController();

    controller.setExportStatus("gateway-error");
    controller.setImportStatus("error");
    expect(item.text).toBe("$(warning) Gateway");
    expect(item.tooltip).toContain("Export path");
    expect(item.tooltip).toContain("Import path");
  });
});
