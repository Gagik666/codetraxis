import chokidar from "chokidar";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import { makeGitignoreWatcher } from "./gitignoreWatcher";
import {
  isCoreAvailable,
  startProjectWatcher,
  type WatchEvent,
} from "../../native/codetraxisCore";
import { WatcherLogger, type WatcherLogLevel } from "./watcherLogger";
import { EventCoalescer, type CoalescerMetrics, type FlushSummary } from "./eventCoalescer";
import { IncrementalTreeEngine } from "../tree/incrementalTreeEngine";
import { snapshotManager } from "../tree/snapshotManager";
import type { TreePatchMessage, TreeResyncMessage } from "../tree/treeTypes";

// ─── Типы событий ────────────────────────────────────────────────────────────

export type ProjectEvent =
  | { type: "tree_changed" }
  | { type: "file_changed"; path: string }
  | { type: "connected"; projectId?: string; revision?: number }
  | TreePatchMessage
  | TreeResyncMessage;

export interface WatcherOptions {
  projectId?: string;
  forceChokidar?: boolean;
  debounceMs?: number;
  logLevel?: WatcherLogLevel;
  disableIncremental?: boolean;
  /** Optional coalesced batch observer for pipeline invalidation adapters. */
  onEventsFlushed?: (summary: FlushSummary, targetDir: string, revision: number) => void;
  /** Optional cleanup callback invoked when the watcher closes. */
  onClose?: () => Promise<void> | void;
}

export interface WatcherHandle {
  backend: "rust" | "chokidar";
  close(): Promise<void> | void;
  getMetrics(): CoalescerMetrics;
  getLogger(): WatcherLogger;
  flushNow(): void;
  getEngine(): IncrementalTreeEngine | null;
}

const DEFAULT_DEBOUNCE_MS = 200;

// ─── Global Agent Transaction Tracking ───────────────────────────────────────
let activeAgentTransaction = false;

export const beginAgentTransaction = (): void => {
  activeAgentTransaction = true;
};

export const endAgentTransaction = (): void => {
  activeAgentTransaction = false;
  if (activeWatcherHandle) {
    activeWatcherHandle.flushNow();
  }
};

export const isAgentTransactionActive = (): boolean => activeAgentTransaction;

// ─── Active Watcher Handle ───────────────────────────────────────────────────
let activeWatcherHandle: WatcherHandle | null = null;
let sharedWss: WebSocketServer | null = null;

export const getActiveWatcher = (): WatcherHandle | null => activeWatcherHandle;

export const stopWatcher = async (): Promise<void> => {
  if (activeWatcherHandle) {
    const handle = activeWatcherHandle;
    activeWatcherHandle = null;
    await handle.close();
  }
};

// ─── Запуск watcher ──────────────────────────────────────────────────────────

export const startWatcher = (
  targetDir: string,
  httpServer?: Server,
  options?: WatcherOptions
): WatcherHandle => {
  // Gracefully close any existing watcher handle if already active (e.g. project switch)
  if (activeWatcherHandle) {
    try {
      activeWatcherHandle.close();
    } catch (err) {
      console.warn("Warning: error closing previous watcher:", err);
    }
    activeWatcherHandle = null;
  }

  const logger = new WatcherLogger(options?.logLevel);
  const coalescer = new EventCoalescer();
  const debounceMs = options?.debounceMs ?? DEFAULT_DEBOUNCE_MS;

  const projectId =
    options?.projectId ??
    (process.env.CODETRAXIS_PROJECT_ID || "codetraxis-project");
  const engine = new IncrementalTreeEngine(projectId, targetDir, {
    onResync: (resync) => broadcast(resync),
  });
  snapshotManager.registerEngine(engine);
  engine.initialize().catch((err) => {
    logger.logError("Failed to initialize incremental tree engine", err);
  });

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  if (httpServer) {
    // WebSocket сервер без привязки к серверу — routing через upgrade event
    sharedWss = new WebSocketServer({ noServer: true });

    // Регистрируем upgrade-обработчик для пути /ws
    httpServer.on("upgrade", (req, socket, head) => {
      let pathname = "";
      try {
        const host = req.headers.host || "127.0.0.1";
        const protocol = (req.socket as { encrypted?: boolean })?.encrypted ? "https" : "http";
        pathname = new URL(req.url ?? "/", `${protocol}://${host}`).pathname;
      } catch {
        pathname = (req.url ?? "").split("?")[0];
      }

      if (pathname === "/ws") {
        sharedWss!.handleUpgrade(req, socket, head, (ws) => {
          sharedWss!.emit("connection", ws, req);
        });
      }
    });

    sharedWss.on("connection", (socket) => {
      // Сразу сообщаем клиенту что подключились с актуальной ревизией
      socket.send(
        JSON.stringify({
          type: "connected",
          projectId: engine.projectId,
          revision: engine.getRevision(),
        } satisfies ProjectEvent)
      );

      socket.on("close", () => {
        // Тихое отключение — не логируем
      });
    });
  }

  const broadcast = (event: ProjectEvent) => {
    if (!sharedWss) return;
    const message = JSON.stringify(event);
    sharedWss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    });
  };

  const flush = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }

    const summary = coalescer.flush();
    const notifyInvalidation = (revision: number) => {
      if (options?.onEventsFlushed && (summary.events.length > 0 || summary.treeChanged)) {
        try {
          options.onEventsFlushed(summary, targetDir, revision);
        } catch (err) {
          logger.logError("Watcher invalidation hook error", err);
        }
      }
    };

    if (!options?.disableIncremental && summary.events.length > 0) {
      engine
        .handleBatch(summary.events)
        .then((patch) => {
          notifyInvalidation(patch ? patch.revision : engine.getRevision());
          if (patch) {
            broadcast(patch);
          } else if (summary.treeChanged) {
            broadcast({ type: "tree_changed" });
          }
        })
        .catch((err) => {
          notifyInvalidation(engine.getRevision());
          logger.logError("Incremental patch error, falling back to full refresh", err);
          broadcast({ type: "tree_changed" });
        });
    } else {
      notifyInvalidation(engine.getRevision());
      if (summary.treeChanged) {
        broadcast({ type: "tree_changed" });
      }
    }

    for (const filePath of summary.fileChanges) {
      broadcast({ type: "file_changed", path: filePath });
    }
  };

  const scheduleBatch = () => {
    if (debounceTimer) clearTimeout(debounceTimer);

    debounceTimer = setTimeout(() => {
      flush();
    }, debounceMs);
  };

  // Dispatch an incoming event through coalescer, logger, and debounce batcher
  const handleIncomingEvent = (
    kind: string,
    relPath: string,
    isDir: boolean,
    source: "rust" | "chokidar",
    rawMessage?: string | null
  ) => {
    if (kind === "rescan") {
      logger.logRescan(rawMessage ?? "queue overflow or inotify limit");
      coalescer.recordEvent("rescan", "", false);
      scheduleBatch();
      return;
    }

    if (kind === "error") {
      logger.logError(rawMessage ?? "unknown error");
      return;
    }

    const res = coalescer.recordEvent(kind, relPath, isDir);

    logger.logFileEvent({
      kind,
      path: relPath,
      source,
      coalesced: res.isCoalesced,
      eventCount: res.totalForPath,
      isAgentTransaction: activeAgentTransaction,
    });

    scheduleBatch();
  };

  // ─── Chokidar Fallback ─────────────────────────────────────────────────────
  const startChokidar = (): WatcherHandle => {
    logger.logStart("chokidar", targetDir);

    const watcher = chokidar.watch(targetDir, {
      ignored: (filePath: string) => {
        if (
          filePath.endsWith(".sock") ||
          filePath.endsWith(".socket") ||
          /com\.apple\.launchd\./i.test(filePath) ||
          filePath.includes("Visual Studio Code-")
        ) {
          return true;
        }
        return makeGitignoreWatcher(targetDir)(filePath);
      },
      ignoreInitial: true,
      persistent: true,
      ignorePermissionErrors: true,
      usePolling: false,
      depth: 10,
      awaitWriteFinish: {
        stabilityThreshold: 150,
        pollInterval: 50,
      },
    });

    const toRel = (fp: string) => path.relative(targetDir, fp).replace(/\\/g, "/");

    watcher
      .on("add", (fp) => handleIncomingEvent("add", toRel(fp), false, "chokidar"))
      .on("addDir", (fp) => handleIncomingEvent("addDir", toRel(fp), true, "chokidar"))
      .on("unlink", (fp) => handleIncomingEvent("unlink", toRel(fp), false, "chokidar"))
      .on("unlinkDir", (fp) => handleIncomingEvent("unlinkDir", toRel(fp), true, "chokidar"))
      .on("change", (fp) => handleIncomingEvent("change", toRel(fp), false, "chokidar"))
      .on("error", (err: unknown) => {
        const e = err as NodeJS.ErrnoException;
        if (e.code === "UNKNOWN" || e.code === "ENOENT") return;
        logger.logError("Chokidar internal error", err);
      });

    const handle: WatcherHandle = {
      backend: "chokidar",
      close: async () => {
        if (activeWatcherHandle === handle) {
          activeWatcherHandle = null;
        }
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        coalescer.clear();
        snapshotManager.removeEngine(engine.projectId);
        logger.logStop("chokidar");
        await watcher.close();
        await options?.onClose?.();
      },
      getMetrics: () => coalescer.getMetrics(),
      getLogger: () => logger,
      flushNow: () => flush(),
      getEngine: () => engine,
    };

    activeWatcherHandle = handle;
    return handle;
  };

  // ─── Rust Native Watcher ───────────────────────────────────────────────────
  if (!options?.forceChokidar && isCoreAvailable()) {
    try {
      logger.logStart("rust", targetDir);

      const nativeWatcher = startProjectWatcher(
        targetDir,
        { respectGitignore: true },
        (event: WatchEvent) => {
          handleIncomingEvent(
            event.kind,
            event.path,
            event.isDir,
            "rust",
            event.message
          );
        }
      );

      const handle: WatcherHandle = {
        backend: "rust",
        close: async () => {
          if (activeWatcherHandle === handle) {
            activeWatcherHandle = null;
          }
          if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }
          coalescer.clear();
          snapshotManager.removeEngine(engine.projectId);
          logger.logStop("rust");
          nativeWatcher.stop();
          await options?.onClose?.();
        },
        getMetrics: () => coalescer.getMetrics(),
        getLogger: () => logger,
        flushNow: () => flush(),
        getEngine: () => engine,
      };

      activeWatcherHandle = handle;
      return handle;
    } catch (err) {
      logger.logError("Failed to initialize Rust watcher, falling back to Chokidar", err);
      return startChokidar();
    }
  }

  return startChokidar();
};
