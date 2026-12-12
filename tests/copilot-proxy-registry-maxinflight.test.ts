import type {
  CopilotProxyGatewayMessage,
  CopilotProxyModel,
  CopilotProxyRequestMessage,
} from "@llm-gateway/shared";
import { describe, expect, it } from "vitest";

import { CopilotProxyConnectionRegistry } from "../src/copilot-proxy/registry.js";

const model: CopilotProxyModel = {
  id: "copilot-gpt-4o",
  name: "GPT-4o via Copilot",
  native_id: "gpt-4o",
  source: "copilot-",
  capabilities: {
    supports_streaming: true,
    supports_tools: true,
    supports_usage: true,
    supports_progress: true,
  },
};

function request(id: string, modelId = "copilot-gpt-4o"): CopilotProxyRequestMessage {
  return {
    type: "request",
    id,
    model: modelId,
    messages: [{ role: "user", content: "Hello" }],
  };
}

describe("CopilotProxyConnectionRegistry maxInflightPerConnection enforcement", () => {
  it("dispatches successfully under capacity (S9)", () => {
    const sent: CopilotProxyGatewayMessage[] = [];
    const registry = new CopilotProxyConnectionRegistry({ maxInflightPerConnection: 4 });

    registry.addConnection("a", (message) => sent.push(message));
    registry.replaceRegistration("a", [model]);

    const handle = registry.dispatchRequest(request("req-1"));

    expect(handle).toBeDefined();
    expect(handle?.connectionId).toBe("a");
    expect(sent).toContainEqual(expect.objectContaining({ type: "request", id: "req-1" }));
  });

  it("rejects dispatch when connection is at capacity (S7)", () => {
    const sent: CopilotProxyGatewayMessage[] = [];
    const registry = new CopilotProxyConnectionRegistry({ maxInflightPerConnection: 2 });

    registry.addConnection("a", (message) => sent.push(message));
    registry.replaceRegistration("a", [model]);

    const first = registry.dispatchRequest(request("req-1"));
    const second = registry.dispatchRequest(request("req-2"));
    const third = registry.dispatchRequest(request("req-3"));

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(third).toBeUndefined();
  });

  it("routes to alternative connection when primary is saturated (S8)", () => {
    const sentA: CopilotProxyGatewayMessage[] = [];
    const sentB: CopilotProxyGatewayMessage[] = [];
    const registry = new CopilotProxyConnectionRegistry({ maxInflightPerConnection: 1 });

    registry.addConnection("a", (message) => sentA.push(message));
    registry.addConnection("b", (message) => sentB.push(message));
    registry.replaceRegistration("a", [model]);
    registry.replaceRegistration("b", [model]);

    const first = registry.dispatchRequest(request("req-1"));
    const second = registry.dispatchRequest(request("req-2"));

    expect(first?.connectionId).toBe("a");
    expect(second?.connectionId).toBe("b");
    expect(sentA).toContainEqual(expect.objectContaining({ type: "request", id: "req-1" }));
    expect(sentB).toContainEqual(expect.objectContaining({ type: "request", id: "req-2" }));
  });

  it("returns undefined when all capable connections are saturated (S10)", () => {
    const registry = new CopilotProxyConnectionRegistry({ maxInflightPerConnection: 1 });

    registry.addConnection("a", () => {});
    registry.addConnection("b", () => {});
    registry.replaceRegistration("a", [model]);
    registry.replaceRegistration("b", [model]);

    registry.dispatchRequest(request("req-1"));
    registry.dispatchRequest(request("req-2"));

    expect(registry.selectConnectionForModel("copilot-gpt-4o")).toBeUndefined();

    const third = registry.dispatchRequest(request("req-3"));
    expect(third).toBeUndefined();
  });

  it("enforces custom maxInflightPerConnection via constructor", () => {
    const sent: CopilotProxyGatewayMessage[] = [];
    const registry = new CopilotProxyConnectionRegistry({ maxInflightPerConnection: 1 });

    registry.addConnection("a", (message) => sent.push(message));
    registry.replaceRegistration("a", [model]);

    const first = registry.dispatchRequest(request("req-1"));
    const second = registry.dispatchRequest(request("req-2"));

    expect(first).toBeDefined();
    expect(second).toBeUndefined();
  });

  it("defaults maxInflightPerConnection to 4 when not passed", () => {
    const sent: CopilotProxyGatewayMessage[] = [];
    const registry = new CopilotProxyConnectionRegistry();

    registry.addConnection("a", (message) => sent.push(message));
    registry.replaceRegistration("a", [model]);

    const handles: Array<ReturnType<typeof registry.dispatchRequest>> = [];
    for (let i = 1; i <= 4; i++) {
      handles.push(registry.dispatchRequest(request(`req-${i}`)));
    }
    const fifth = registry.dispatchRequest(request("req-5"));

    for (const handle of handles) {
      expect(handle).toBeDefined();
    }
    expect(fifth).toBeUndefined();
  });
});
