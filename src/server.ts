import { pathToFileURL } from "node:url";

import { createApp } from "./app.js";
import { loadConfigForRuntime } from "./config.js";
import { closeDatabase, openDatabase } from "./db/index.js";
import { allMigrations } from "./db/migrations/all.js";
import { runMigrations } from "./db/migrations/index.js";
import { applyDatabaseFallbackConfig, initRuntimeConfigLogger } from "./runtime-config.js";
import { initRepositoryLogger } from "./db/repository.js";

/**
 * A minimal view of the Fastify logger surface we use. Kept structural so the
 * shutdown controller can be unit-tested without spinning up a real Fastify
 * instance; `app.log` satisfies this at runtime.
 */
interface ShutdownLogger {
  error(obj: Record<string, unknown>): void;
}

/**
 * Dependencies the shutdown controller closes over. Every side effect
 * (`app.close`, `closeDatabase`, `process.exit`, the logger) is injected so the
 * controller is deterministic and unit-testable without real timers, a real
 * database, or a real process exit.
 */
interface ShutdownDeps {
  log: ShutdownLogger | undefined;
  closeApp: () => Promise<unknown>;
  closeDatabase: () => Promise<unknown>;
  exit: (code: number) => void;
}

/**
 * Minimal emitter surface for the two fatal events. Structural so a unit test
 * can pass a fake emitter (or the real `process`) without depending on the
 * full `NodeJS.Process` type.
 */
interface FatalEventEmitter {
  on(event: "unhandledRejection", listener: (error: unknown) => void): unknown;
  on(event: "uncaughtException", listener: (error: unknown) => void): unknown;
  off(event: "unhandledRejection", listener: (error: unknown) => void): unknown;
  off(event: "uncaughtException", listener: (error: unknown) => void): unknown;
}

interface ShutdownController {
  /**
   * Run the graceful-shutdown sequence (`closeApp` → `closeDatabase` →
   * `exit`). Runs at most once — a `shuttingDown` guard makes a second fatal
   * event during shutdown a no-op for the close sequence (the second event is
   * still logged by its own handler before reaching `shutdown`). Resolves
   * once the close sequence has finished (or immediately if a shutdown is
   * already in progress) so callers — and tests — can await it.
   */
  shutdown: (reason: string, exitCode: number) => Promise<void>;
  /**
   * Register `unhandledRejection` and `uncaughtException` handlers on the
   * given emitter. Uses `on` (not `once`) so a second fatal event during
   * shutdown still logs; the `shutdown` guard prevents a double close.
   * Returns a teardown that removes exactly the handlers it registered.
   */
  registerFatalHandlers: (target: FatalEventEmitter) => () => void;
}

/**
 * Build the shared graceful-shutdown sequence used by both the signal handlers
 * (SIGINT/SIGTERM → exit 0) and the fatal event handlers
 * (`unhandledRejection`/`uncaughtException` → exit 1). Centralising it here
 * avoids copy-pasting the close sequence across each handler.
 */
function createShutdownController(deps: ShutdownDeps): ShutdownController {
  let shuttingDown = false;

  /**
   * Run the close sequence. `shuttingDown` is set synchronously before the
   * first `await` so a second fatal event arriving mid-shutdown is a no-op
   * for the close sequence (its own handler still logs before reaching here).
   */
  async function runCloseSequence(exitCode: number): Promise<void> {
    shuttingDown = true;
    try {
      await deps.closeApp();
    } catch {
      // Best-effort: a failing app close must not block the database close.
    }
    try {
      await deps.closeDatabase();
    } catch {
      // Best-effort: a failing database close must not block the exit. The
      // fatal event was already logged; nothing further to do here.
    }
    deps.exit(exitCode);
  }

  function shutdown(reason: string, exitCode: number): Promise<void> {
    void reason;
    if (shuttingDown) {
      return Promise.resolve();
    }
    return runCloseSequence(exitCode);
  }

  function logFatal(event: string, error: unknown): void {
    const errorClass = error instanceof Error ? error.constructor.name : typeof error;
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    const payload: Record<string, unknown> = {
      event,
      errorClass,
      message,
    };
    if (stack !== undefined) {
      payload.stack = stack;
    }
    if (deps.log !== undefined) {
      deps.log.error(payload);
    } else {
      // Fallback so a fatal event is never invisible if the Fastify logger is
      // unavailable (e.g. before `createApp` returned).
      // eslint-disable-next-line no-console
      console.error(JSON.stringify(payload));
    }
  }

  function registerFatalHandlers(target: FatalEventEmitter): () => void {
    const onUnhandledRejection = (error: unknown): void => {
      logFatal("unhandledRejection", error);
      void shutdown("unhandledRejection", 1);
    };
    const onUncaughtException = (error: unknown): void => {
      logFatal("uncaughtException", error);
      void shutdown("uncaughtException", 1);
    };
    target.on("unhandledRejection", onUnhandledRejection);
    target.on("uncaughtException", onUncaughtException);
    return () => {
      target.off("unhandledRejection", onUnhandledRejection);
      target.off("uncaughtException", onUncaughtException);
    };
  }

  return { shutdown, registerFatalHandlers };
}

export { createShutdownController };
export type { ShutdownController, ShutdownDeps, ShutdownLogger };

/**
 * True when this module is the Node entry point (`node dist/server.js` or
 * `tsx src/server.ts`), false when imported (e.g. by a unit test). Guards the
 * top-level bootstrap so importing `server.ts` for its exported helpers does
 * not open the database or bind a listening port.
 */
function isMainModule(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  return import.meta.url === pathToFileURL(process.argv[1]).href;
}

async function main(): Promise<void> {
  const db = openDatabase();
  await runMigrations(db, allMigrations);
  const { config: loadedConfig, sourcePresence } = loadConfigForRuntime();
  const config = await applyDatabaseFallbackConfig(loadedConfig, sourcePresence, process.env);
  const app = createApp({ config });
  // D1: route DB status-transition logs through the Fastify logger so the
  // gateway's redaction policy applies. Wired after createApp returns app.log
  // and before app.listen.
  initRepositoryLogger(app.log);
  // D1: route gateway-config reload events through the Fastify logger too, so
  // the redaction policy applies and post-bootstrap admin writes are observable.
  // Wired right after initRepositoryLogger; the bootstrap reload already ran
  // (above, in applyDatabaseFallbackConfig) under the noop default and is
  // intentionally silent (D5).
  initRuntimeConfigLogger(app.log);

  const controller = createShutdownController({
    log: app.log as unknown as ShutdownLogger,
    closeApp: () => app.close(),
    closeDatabase,
    exit: (code) => process.exit(code),
  });

  const shutdownSignals = ["SIGINT", "SIGTERM"] as const;
  for (const signal of shutdownSignals) {
    process.once(signal, () => {
      void controller.shutdown(signal, 0);
    });
  }

  // Fatal event handlers: log a structured error (through app.log so the
  // redaction policy applies) and trigger the same graceful-shutdown path as
  // the signal handlers, exiting 1. Registered with `on` so a second fatal
  // event during shutdown still logs; the controller's `shuttingDown` guard
  // keeps the close sequence single-shot.
  controller.registerFatalHandlers(process);

  try {
    await app.listen({
      host: config.host,
      port: config.port,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to start server: ${message}`);
    await closeDatabase();
    process.exit(1);
  }
}

if (isMainModule()) {
  await main();
}
