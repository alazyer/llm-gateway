// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";

import Chat from "../pages/chat.vue";
import type { AiChatMessageListResponse, AiChatSessionListResponse } from "../composables/useGatewayApi";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("retries model discovery and restores the active session model", async () => {
  const listChatModels = vi.fn()
    .mockRejectedValueOnce(new Error("Models unavailable"))
    .mockResolvedValueOnce(["model-a", "model-b"].map((id) => ({
      id, displayName: id, inputModalities: ["text"], supportsStreaming: true, supportsToolCalls: false,
    })));
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: [{ sessionId: "s1", title: "Chat", model: "model-b", archived: false, updatedAt: Date.now() }],
      nextCursor: null,
    }),
    listSessionMessages: async () => ({ data: [], nextCursor: null }),
    listChatModels,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("Models unavailable");
  await wrapper.findAll("button").find((button) => button.text() === "Chat")!.trigger("click");
  await flushPromises();
  await wrapper.get('[role="alert"] button').trigger("click");
  await flushPromises();

  expect(listChatModels).toHaveBeenCalledTimes(2);
  expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  expect((wrapper.get('select[aria-label="Active model"]').element as HTMLSelectElement).value).toBe("model-b");
  wrapper.unmount();
});

it("loads older sessions using the next cursor", async () => {
  const listSessions = vi.fn()
    .mockResolvedValueOnce({ data: [], nextCursor: "next-page" })
    .mockResolvedValueOnce({
      data: [{ sessionId: "older", title: "Older chat", archived: false, updatedAt: Date.now() }],
      nextCursor: null,
    });
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions,
    listChatModels: async () => [],
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  const loadMore = wrapper.findAll("button").find((button) => button.text().includes("Load older sessions"));
  expect(loadMore).toBeDefined();
  await loadMore!.trigger("click");
  await flushPromises();

  expect(listSessions).toHaveBeenLastCalledWith({
    limit: 20,
    archived: "active",
    cursor: "next-page",
  });
  expect(wrapper.text()).toContain("Older chat");
  wrapper.unmount();
});

it("loads later messages without losing the first history page", async () => {
  const message = (content: string) => ({
    messageId: content, role: "user", content, attachments: [], status: "done",
    model: null, requestId: null, usage: null, createdAt: 1,
  });
  const listSessionMessages = vi.fn()
    .mockResolvedValueOnce({ data: [message("first message")], nextCursor: "next-message" })
    .mockResolvedValueOnce({ data: [message("later message")], nextCursor: null });
  const streamAiChatMessage = vi.fn();
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: [{ sessionId: "s1", title: "Chat", archived: false, updatedAt: Date.now() }],
      nextCursor: null,
    }),
    listChatModels: async () => [],
    listSessionMessages,
    streamAiChatMessage,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  const chat = wrapper.findAll("button").find((button) => button.text() === "Chat");
  expect(chat).toBeDefined();
  await chat!.trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="log"]').text()).toContain("first message");
  await wrapper.get("#chat-prompt").setValue("hello");
  await wrapper.get("form.chat-composer").trigger("submit");
  expect(streamAiChatMessage).not.toHaveBeenCalled();
  expect(wrapper.text()).toContain("Load newer messages before sending.");
  const loadMore = wrapper.findAll("button").find((button) => button.text().includes("Load newer messages"));
  expect(loadMore).toBeDefined();
  await loadMore!.trigger("click");
  await flushPromises();

  expect(listSessionMessages).toHaveBeenLastCalledWith({
    sessionId: "s1", limit: 50, cursor: "next-message",
  });
  expect(wrapper.get('[role="log"]').text()).toContain("first message");
  expect(wrapper.get('[role="log"]').text()).toContain("later message");
  expect(wrapper.findAll("button").some((button) => button.text().includes("Load newer messages"))).toBe(false);
  expect(wrapper.findAll("button").find((button) => button.text() === "Send")?.attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});

it.each([false, true])("shows a retryable history error (later page: %s)", async (laterPage) => {
  const message = (content: string) => ({
    messageId: content, role: "user", content, attachments: [], status: "done",
    model: null, requestId: null, usage: null, createdAt: 1,
  });
  const listSessionMessages = vi.fn();
  if (laterPage) {
    listSessionMessages.mockResolvedValueOnce({ data: [message("first")], nextCursor: "cursor-1" });
  }
  listSessionMessages
    .mockRejectedValueOnce(new Error("History unavailable"))
    .mockResolvedValueOnce({ data: [message("recovered")], nextCursor: null });
  const streamAiChatMessage = vi.fn();
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: [{ sessionId: "s1", title: "Chat", archived: false, updatedAt: Date.now() }],
      nextCursor: null,
    }),
    listChatModels: async () => [],
    listSessionMessages,
    streamAiChatMessage,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  await wrapper.findAll("button").find((button) => button.text() === "Chat")!.trigger("click");
  await flushPromises();
  if (laterPage) {
    await wrapper.findAll("button").find((button) => button.text() === "Load newer messages")!.trigger("click");
    await flushPromises();
  }

  expect(wrapper.get('[role="log"] [role="alert"]').text()).toContain("History unavailable");
  await wrapper.get("#chat-prompt").setValue("hello");
  await wrapper.get("form.chat-composer").trigger("submit");
  expect(streamAiChatMessage).not.toHaveBeenCalled();
  const retry = wrapper.findAll("button").find((button) => button.text() === "Retry");
  expect(retry).toBeDefined();
  await retry!.trigger("click");
  await flushPromises();
  expect(listSessionMessages).toHaveBeenLastCalledWith({
    sessionId: "s1", limit: 50, ...(laterPage ? { cursor: "cursor-1" } : {}),
  });
  expect(wrapper.find('[role="log"] [role="alert"]').exists()).toBe(false);
  expect(wrapper.get('[role="log"]').text()).toContain("recovered");
  if (laterPage) expect(wrapper.get('[role="log"]').text()).toContain("first");
  expect(wrapper.findAll("button").find((button) => button.text() === "Send")?.attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});

it("clears history errors when starting a new conversation", async () => {
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: [{ sessionId: "s1", title: "Chat", archived: false, updatedAt: Date.now() }],
      nextCursor: null,
    }),
    listChatModels: async () => [],
    listSessionMessages: vi.fn().mockRejectedValue(new Error("History unavailable")),
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  await wrapper.findAll("button").find((button) => button.text() === "Chat")!.trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="log"] [role="alert"]').text()).toContain("History unavailable");
  await wrapper.findAll("button").find((button) => button.text() === "New chat")!.trigger("click");
  await wrapper.get("#chat-prompt").setValue("hello");
  expect(wrapper.find('[role="log"] [role="alert"]').exists()).toBe(false);
  expect(wrapper.findAll("button").find((button) => button.text() === "Send")?.attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});

it.each(["leave archived view", "archive selected session", "restore selected session"])("does not send to a hidden session after %s", async (scenario) => {
  const archived = scenario !== "archive selected session";
  const streamAiChatMessage = vi.fn().mockResolvedValue(undefined);
  let finishHistory: ((result: AiChatMessageListResponse) => void) | undefined;
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async ({ archived: scope }: { archived: string }) => ({
      data: scope === (archived ? "archived" : "active")
        ? [{ sessionId: "s1", title: "Chat", archived, archivedAt: null, updatedAt: Date.now() }]
        : [],
      nextCursor: null,
    }),
    listChatModels: async () => [],
    listSessionMessages: () => new Promise<AiChatMessageListResponse>((resolve) => { finishHistory = resolve; }),
    archiveSession: vi.fn().mockResolvedValue(undefined),
    streamAiChatMessage,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: {
        props: ["items"],
        template: '<div><button v-for="item in items.flat()" :key="item.label" @click="item.onSelect()">{{ item.label }}</button></div>',
      },
      UModal: true,
    } },
  });
  await flushPromises();
  if (archived) {
    await wrapper.get('button[aria-label="View archived sessions"]').trigger("click");
    await flushPromises();
  }
  await wrapper.findAll("button").find((button) => button.text() === "Chat")!.trigger("click");
  if (scenario === "leave archived view") {
    await wrapper.get('button[aria-label="Back to active sessions"]').trigger("click");
  } else {
    const action = archived ? "Unarchive" : "Archive";
    await wrapper.findAll("button").find((button) => button.text() === action)!.trigger("click");
  }
  await flushPromises();
  finishHistory?.({ data: [{
    messageId: "old", role: "user", content: "old message", attachments: [], status: "done",
    model: null, requestId: null, usage: null, createdAt: 1,
  }], nextCursor: null });
  await flushPromises();
  expect(wrapper.get('[role="log"]').text()).not.toContain("old message");
  await wrapper.get("#chat-prompt").setValue("new message");
  await wrapper.get("form.chat-composer").trigger("submit");
  expect(streamAiChatMessage).toHaveBeenCalledOnce();
  expect(streamAiChatMessage.mock.calls[0]![0].sessionId).toBeUndefined();
  wrapper.unmount();
});

it("keeps a different session selected when an archive finishes", async () => {
  let finishArchive: (() => void) | undefined;
  const streamAiChatMessage = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: ["A", "B"].map((id) => ({
        sessionId: id, title: `Chat ${id}`, archived: false, archivedAt: null, updatedAt: Date.now(),
      })),
      nextCursor: null,
    }),
    listChatModels: async () => [],
    listSessionMessages: async () => ({ data: [], nextCursor: null }),
    archiveSession: () => new Promise<void>((resolve) => { finishArchive = resolve; }),
    streamAiChatMessage,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: {
        props: ["items"],
        template: '<div><button v-for="item in items.flat()" :key="item.label" @click="item.onSelect()">{{ item.label }}</button></div>',
      },
      UModal: true,
    } },
  });
  await flushPromises();
  await wrapper.findAll("button").find((button) => button.text() === "Chat A")!.trigger("click");
  await flushPromises();
  await wrapper.findAll("button").find((button) => button.text() === "Archive")!.trigger("click");
  await wrapper.findAll("button").find((button) => button.text() === "Chat B")!.trigger("click");
  await flushPromises();
  finishArchive?.();
  await flushPromises();
  await wrapper.get("#chat-prompt").setValue("hello");
  await wrapper.get("form.chat-composer").trigger("submit");
  expect(streamAiChatMessage.mock.calls[0]![0].sessionId).toBe("B");
  wrapper.unmount();
});

it.each(["rename", "archive", "clear", "delete"])("shows and clears %s failures", async (operation) => {
  const action = vi.fn().mockRejectedValueOnce(new Error(`${operation} failed`)).mockResolvedValue(undefined);
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: [{ sessionId: "s1", title: "Chat", archived: false, archivedAt: null, updatedAt: Date.now() }],
      nextCursor: null,
    }),
    listChatModels: async () => [],
    renameSession: action,
    archiveSession: action,
    clearSession: action,
    deleteSession: action,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: {
        props: ["items"],
        template: '<div><button v-for="item in items.flat()" :key="item.label" @click="item.onSelect()">{{ item.label }}</button></div>',
      },
      UModal: { props: ["open"], template: '<div v-if="open"><slot name="footer" /></div>' },
    } },
  });
  await flushPromises();
  const attempt = async () => {
    if (operation === "rename") {
      await wrapper.get('button[aria-label="Rename session"]').trigger("click");
      const input = wrapper.get('input[maxlength="120"]');
      await input.setValue("New title");
      await input.trigger("keydown.enter");
    } else {
      const menuText = operation === "archive" ? "Archive" : operation === "clear" ? "Clear messages" : "Delete";
      await wrapper.findAll("button").find((button) => button.text() === menuText)!.trigger("click");
      if (operation !== "archive") {
        const confirmText = operation === "clear" ? "Clear messages" : "Delete session";
        await wrapper.findAll("button").filter((button) => button.text() === confirmText).at(-1)!.trigger("click");
      }
    }
    await flushPromises();
  };
  await attempt();
  expect(wrapper.get('aside [role="alert"]').text()).toContain(`${operation} failed`);
  if (operation === "archive") {
    await wrapper.get('aside [role="alert"] button').trigger("click");
    expect(wrapper.find('aside [role="alert"]').exists()).toBe(false);
  }
  await attempt();
  expect(wrapper.find('aside [role="alert"]').exists()).toBe(false);
  expect(action).toHaveBeenCalledTimes(2);
  wrapper.unmount();
});

it("restores archive state when the request fails", async () => {
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: [{ sessionId: "s1", title: "Chat", archived: false, archivedAt: null, updatedAt: Date.now() }],
      nextCursor: null,
    }),
    listChatModels: async () => [],
    archiveSession: vi.fn().mockRejectedValue(new Error("Archive failed")),
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: {
        props: ["items"],
        template: '<div><button v-for="item in items.flat()" :key="item.label" @click="item.onSelect()">{{ item.label }}</button></div>',
      },
      UModal: true,
    } },
  });
  await flushPromises();
  const archive = wrapper.findAll("button").find((button) => button.text() === "Archive");
  expect(archive).toBeDefined();
  await archive!.trigger("click");
  await flushPromises();

  expect(wrapper.text()).toContain("Archive failed");
  expect(wrapper.findAll("button").some((button) => button.text() === "Archive")).toBe(true);
  expect(wrapper.findAll("button").some((button) => button.text() === "Unarchive")).toBe(false);
  wrapper.unmount();
});

it("blocks sending while a session mutation is pending", async () => {
  let finishArchive: (() => void) | undefined;
  const streamAiChatMessage = vi.fn();
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: [{ sessionId: "s1", title: "Chat", archived: false, archivedAt: null, updatedAt: Date.now() }],
      nextCursor: null,
    }),
    listChatModels: async () => [],
    archiveSession: () => new Promise<void>((resolve) => { finishArchive = resolve; }),
    streamAiChatMessage,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: {
        props: ["items"],
        template: '<div><button v-for="item in items.flat()" :key="item.label" @click="item.onSelect()">{{ item.label }}</button></div>',
      },
      UModal: true,
    } },
  });
  await flushPromises();
  await wrapper.findAll("button").find((button) => button.text() === "Archive")!.trigger("click");
  await wrapper.get("#chat-prompt").setValue("hello");
  await wrapper.get("form.chat-composer").trigger("submit");
  expect(streamAiChatMessage).not.toHaveBeenCalled();
  expect(wrapper.findAll("button").find((button) => button.text() === "Send")?.attributes("disabled")).toBeDefined();
  finishArchive?.();
  await flushPromises();
  expect(wrapper.findAll("button").find((button) => button.text() === "Send")?.attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});

it("ignores outdated history when switching away and back to a session", async () => {
  const pending: Array<(result: AiChatMessageListResponse) => void> = [];
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: ["A", "B"].map((id) => ({
        sessionId: id, title: `Chat ${id}`, archived: false, updatedAt: Date.now(),
      })),
      nextCursor: null,
    }),
    listChatModels: async () => [],
    listSessionMessages: () => new Promise<AiChatMessageListResponse>((resolve) => pending.push(resolve)),
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  for (const title of ["Chat A", "Chat B", "Chat A"]) {
    const button = wrapper.findAll("button").find((item) => item.text().includes(title));
    expect(button).toBeDefined();
    await button!.trigger("click");
  }
  const page = (content: string): AiChatMessageListResponse => ({
    data: [{
      messageId: content, role: "user", content, attachments: [], status: "done",
      model: null, requestId: null, usage: null, createdAt: 1,
    }],
    nextCursor: null,
  });
  expect(pending).toHaveLength(3);
  pending[1]!(page("stale B"));
  await flushPromises();
  expect(wrapper.get('[role="log"]').text()).toContain("Loading messages");
  pending[2]!(page("latest A"));
  await flushPromises();
  pending[0]!(page("stale A"));
  await flushPromises();

  expect(wrapper.get('[role="log"]').text()).toContain("latest A");
  expect(wrapper.get('[role="log"]').text()).not.toContain("stale");
  wrapper.unmount();
});

it("ignores outdated session lists when switching scopes", async () => {
  const pending: Array<(result: AiChatSessionListResponse) => void> = [];
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: () => new Promise<AiChatSessionListResponse>((resolve) => pending.push(resolve)),
    listChatModels: async () => [],
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await wrapper.get('button[aria-label="View archived sessions"]').trigger("click");
  await wrapper.get('button[aria-label="Back to active sessions"]').trigger("click");
  expect(pending).toHaveLength(3);
  const page = (title: string): AiChatSessionListResponse => ({
    data: [{
      sessionId: title, title, model: null, archived: false, archivedAt: null, createdAt: 1, updatedAt: 1,
    }],
    nextCursor: null,
  });
  pending[1]!(page("Stale archived"));
  await flushPromises();
  expect(wrapper.text()).toContain("Loading sessions");
  pending[2]!(page("Latest active"));
  await flushPromises();
  pending[0]!(page("Stale active"));
  await flushPromises();

  expect(wrapper.text()).toContain("Latest active");
  expect(wrapper.text()).not.toContain("Stale active");
  expect(wrapper.text()).not.toContain("Stale archived");
  wrapper.unmount();
});

it("does not display sessions from the previous scope when a scope change fails", async () => {
  const listSessions = vi.fn()
    .mockResolvedValueOnce({
      data: [{ sessionId: "s1", title: "Active chat", archived: false, updatedAt: Date.now() }],
      nextCursor: null,
    })
    .mockRejectedValueOnce(new Error("Could not load archived sessions"))
    .mockResolvedValueOnce({ data: [], nextCursor: null });
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions,
    listChatModels: async () => [],
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  expect(wrapper.text()).toContain("Active chat");
  await wrapper.get('button[aria-label="View archived sessions"]').trigger("click");
  await flushPromises();

  expect(wrapper.get('[role="alert"]').text()).toContain("Could not load archived sessions");
  expect(wrapper.text()).not.toContain("Active chat");
  expect(wrapper.text()).not.toContain("No archived sessions.");
  const retry = wrapper.findAll("button").find((button) => button.text() === "Retry");
  expect(retry).toBeDefined();
  await retry!.trigger("click");
  await flushPromises();
  expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  expect(wrapper.text()).toContain("No archived sessions.");
  expect(listSessions).toHaveBeenLastCalledWith({ limit: 20, archived: "archived" });
  wrapper.unmount();
});
