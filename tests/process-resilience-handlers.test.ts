import { describe, expect, it, vi } from "vitest";

import { createShutdownController } from "../src/server.js";

/**
 * Minimal in-process event emitter that mirrors the `on`/`off` surface of
 * `NodeJS.Process` for the two fatal events. Lets the test register handlers
 * against a controllable target instead of the real `process` (which would
 * leak listeners across tests and require global state teardown).
 */
type FatalListener = (error: unknown) => void;
class FakeFatalEmitter {
  private readonly unhandledRejection = new Set<FatalListener>();
  private readonly uncaughtException = new Set<FatalListener>();

  on(event: "unhandledRejection" | "uncaughtException", listener: FatalListener): this {
    if (event === "unhandledRejection") {
      this.unhandledRejection.add(listener);
    } else {
      this.uncaughtException.add(listener);
    }
    return this;
  }

  off(event: "unhandledRejection" | "uncaughtException", listener: FatalListener): this {
    if (event === "unhandledRejection") {
      this.unhandledRejection.delete(listener);
    } else {
      this.uncaughtException.delete(listener);
    }
    return this;
  }

  emit(event: "unhandledRejection" | "uncaughtException", error: unknown): void {
    const listeners = event === "unhandledRejection" ? this.unhandledRejection : this.uncaughtException;
    for (const listener of listeners) {
      listener(error);
    }
  }

  listenerCount(event: "unhandledRejection" | "uncaughtException"): number {
    return (event === "unhandledRejection" ? this.unhandledRejection : this.uncaughtException).size;
  }
}

/**
 * Drain the microtask queue so the controller's
 * `await closeApp() → await closeDatabase() → exit()` chain settles without
 * real timers. `closeApp`/`closeDatabase` are stubbed to resolved promises,
 * so a few queued microtasks advance the full chain.
 */
async function flushMicrotasks(): Promise<void> {
  // Each `await` of an already-resolved promise schedules one microtask; two
  // awaits in the close sequence plus the handler's `void shutdown(...)`
  // indirection need a handful of flushes to fully drain.
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function makeDeps() {
  const log = { error: vi.fn() };
  const closeApp = vi.fn(async () => undefined);
  const closeDatabase = vi.fn(async () => undefined);
  const exit = vi.fn((_code: number) => undefined);
  return { log, closeApp, closeDatabase, exit };
}

describe("createShutdownController — process resilience handlers", () => {
  it("registers unhandledRejection and uncaughtException handlers with `on` (not `once`)", () => {
    const emitter = new FakeFatalEmitter();
    const controller = createShutdownController({ ...makeDeps(), log: undefined });

    const teardown = controller.registerFatalHandlers(emitter);

    expect(emitter.listenerCount("unhandledRejection")).toBe(1);
    expect(emitter.listenerCount("uncaughtException")).toBe(1);

    teardown();

    expect(emitter.listenerCount("unhandledRejection")).toBe(0);
    expect(emitter.listenerCount("uncaughtException")).toBe(0);
  });

  it("logs a structured error and runs the close sequence on an unhandled rejection (exit 1)", async () => {
    const emitter = new FakeFatalEmitter();
    const deps = makeDeps();
    const controller = createShutdownController(deps);

    controller.registerFatalHandlers(emitter);

    const error = new Error("boom");
    emitter.emit("unhandledRejection", error);
    await flushMicrotasks();

    expect(deps.log.error).toHaveBeenCalledTimes(1);
    expect(deps.log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "unhandledRejection",
        errorClass: "Error",
        message: "boom",
        stack: expect.any(String),
      }),
    );
    expect(deps.closeApp).toHaveBeenCalledTimes(1);
    expect(deps.closeDatabase).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledWith(1);

    // Close sequence ordering: closeApp resolves before closeDatabase is awaited.
    const closeAppOrder = deps.closeApp.mock.invocationCallOrder[0];
    const closeDbOrder = deps.closeDatabase.mock.invocationCallOrder[0];
    expect(closeDbOrder).toBeGreaterThan(closeAppOrder);
  });

  it("routes the fatal error through the provided logger so the redaction policy applies", async () => {
    const emitter = new FakeFatalEmitter();
    const deps = makeDeps();
    const controller = createShutdownController(deps);

    controller.registerFatalHandlers(emitter);

    emitter.emit("uncaughtException", { kind: "weird" });
    await flushMicrotasks();

    // Non-Error payloads are still logged with a class-ish label and stringified message.
    expect(deps.log.error).toHaveBeenCalledTimes(1);
    expect(deps.log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "uncaughtException",
        errorClass: "object",
        message: String({ kind: "weird" }),
      }),
    );
    expect(deps.exit).toHaveBeenCalledWith(1);
  });

  it("does not duplicate the close sequence on a second fatal event during shutdown", async () => {
    const emitter = new FakeFatalEmitter();
    const deps = makeDeps();
    const controller = createShutdownController(deps);

    controller.registerFatalHandlers(emitter);

    // First fatal event kicks off shutdown.
    emitter.emit("unhandledRejection", new Error("first"));
    // Second fatal event arrives before the first close sequence has settled.
    // `on` (not `once`) means its handler still runs and still logs, but the
    // `shuttingDown` guard keeps the close sequence single-shot.
    emitter.emit("uncaughtException", new Error("second"));
    await flushMicrotasks();

    // Both events logged.
    expect(deps.log.error).toHaveBeenCalledTimes(2);
    // But the close sequence ran exactly once.
    expect(deps.closeApp).toHaveBeenCalledTimes(1);
    expect(deps.closeDatabase).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledTimes(1);
  });

  it("keeps SIGINT/SIGTERM behavior unchanged: shutdown(signal, 0) exits 0, once", async () => {
    const deps = makeDeps();
    const controller = createShutdownController(deps);

    await controller.shutdown("SIGTERM", 0);
    // A second signal-driven shutdown must be a no-op for the close sequence.
    await controller.shutdown("SIGINT", 0);

    expect(deps.closeApp).toHaveBeenCalledTimes(1);
    expect(deps.closeDatabase).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledWith(0);
  });

  it("still exits when closeApp rejects (best-effort closeDatabase then exit)", async () => {
    const emitter = new FakeFatalEmitter();
    const deps = makeDeps();
    deps.closeApp.mockRejectedValueOnce(new Error("close failed"));
    const controller = createShutdownController(deps);

    controller.registerFatalHandlers(emitter);
    emitter.emit("unhandledRejection", new Error("fatal"));
    await flushMicrotasks();

    expect(deps.closeDatabase).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledWith(1);
  });
});
