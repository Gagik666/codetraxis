import chokidar from "chokidar";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import { makeGitignoreWatcher } from "./gitignoreWatcher";
import {
  isCoreAvailable,
  startProjectWatcherAsync,
  type NativeWatcher,
  type WatchEvent,
} from "../../native/codetraxisCore";
import { WatcherLogger, type WatcherLogLevel } from "./watcherLogger";
import { EventCoalescer, type CoalescerMetrics, type FlushSummary } from "./eventCoalescer";
import { IncrementalTreeEngine } from "../tree/incrementalTreeEngine";
import { snapshotManager } from "../tree/snapshotManager";
import type { TreePatchMessage, TreeResyncMessage } from "../tree/treeTypes";
import {
  findManagedSkillBundleRoot,
  findManagedSkillCandidateRoot,
  isManagedSkillMetadataPath,
} from "../../skills/managedSkillBundles";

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
  /** Resolves when the backend is actively observing post-start filesystem changes. */
  ready(): Promise<void>;
  /** True when watcher startup reported truncation/overflow or failed to establish full coverage. */
  isCoverageUncertain?(): boolean;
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
  for (const handle of activeWatcherHandles.values()) {
    handle.flushNow();
  }
};

export const isAgentTransactionActive = (): boolean => activeAgentTransaction;

// ─── Active Watcher Handle ───────────────────────────────────────────────────
const activeWatcherHandles = new Map<string, WatcherHandle>();
let lastActiveWatcherKey: string | null = null;
const websocketServers = new WeakMap<Server, WebSocketServer>();

function canonicalWatcherKey(targetDir: string): string {
  const resolved = path.resolve(targetDir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export const getActiveWatcher = (targetDir?: string): WatcherHandle | null => {
  if (targetDir) return activeWatcherHandles.get(canonicalWatcherKey(targetDir)) ?? null;
  return lastActiveWatcherKey ? activeWatcherHandles.get(lastActiveWatcherKey) ?? null : null;
};

export const stopWatcher = async (targetDir?: string): Promise<void> => {
  if (targetDir) {
    await activeWatcherHandles.get(canonicalWatcherKey(targetDir))?.close();
    return;
  }
  await Promise.all(Array.from(activeWatcherHandles.values(), (handle) => handle.close()));
};

// ─── Запуск watcher ──────────────────────────────────────────────────────────

export const startWatcher = (
  targetDir: string,
  httpServer?: Server,
  options?: WatcherOptions
): WatcherHandle => {
  const watcherKey = canonicalWatcherKey(targetDir);
  const existingHandle = activeWatcherHandles.get(watcherKey);
  if (existingHandle) {
    try {
      existingHandle.close();
    } catch (err) {
      console.warn("Warning: error closing existing project watcher:", err);
    }
    activeWatcherHandles.delete(watcherKey);
  }

  const logger = new WatcherLogger(options?.logLevel);
  const coalescer = new EventCoalescer();
  const debounceMs = options?.debounceMs ?? DEFAULT_DEBOUNCE_MS;

  const projectId =
    options?.projectId ??
    (process.env.CODETRAXIS_PROJECT_ID || "codetraxis-project");

  // Coverage barrier: guarantees no caller (including early GET /api/tree) can
  // run the baseline tree scan before active watcher coverage is established.
  let resolveCoverage!: () => void;
  let rejectCoverage!: (err: unknown) => void;
  let coverageSettled = false;
  const coveragePromise = new Promise<void>((resolve, reject) => {
    resolveCoverage = () => {
      if (coverageSettled) return;
      coverageSettled = true;
      resolve();
    };
    rejectCoverage = (err: unknown) => {
      if (coverageSettled) return;
      coverageSettled = true;
      reject(err);
    };
  });
  // Prevent unhandledRejection if coverage fails before any caller awaits it.
  coveragePromise.catch(() => {});

  const engine = new IncrementalTreeEngine(projectId, targetDir, {
    onResync: (resync) => broadcast(resync),
    beforeInitialize: () => coveragePromise,
  });
  snapshotManager.registerEngine(engine);

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let projectWss: WebSocketServer | null = null;

  if (httpServer) {
    projectWss = websocketServers.get(httpServer) ?? null;
  }
  if (httpServer && !projectWss) {
    // WebSocket сервер без привязки к серверу — routing через upgrade event
    projectWss = new WebSocketServer({ noServer: true });
    websocketServers.set(httpServer, projectWss);
    const serverWss = projectWss;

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
        serverWss.handleUpgrade(req, socket, head, (ws) => {
          serverWss.emit("connection", ws, req);
        });
      }
    });

    serverWss.on("connection", (socket) => {
      // Сразу сообщаем клиенту что подключились с актуальной ревизией
      socket.send(
        JSON.stringify({
          type: "connected",
          projectId: getActiveWatcher()?.getEngine()?.projectId,
          revision: getActiveWatcher()?.getEngine()?.getRevision(),
        } satisfies ProjectEvent)
      );

      socket.on("close", () => {
        // Тихое отключение — не логируем
      });
    });
  }

  const broadcast = (event: ProjectEvent) => {
    if (!projectWss) return;
    const message = JSON.stringify(event);
    projectWss.clients.forEach((client) => {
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
    rawMessage?: string | null,
    oldPath?: string | null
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

    // Ownership marker transitions reconcile the whole bundle. Other events
    // inside a currently managed bundle are irrelevant to project intelligence.
    if (isManagedSkillMetadataPath(relPath)) {
      const candidateRoot = findManagedSkillCandidateRoot(relPath);
      if (candidateRoot) {
        const managedRoot = findManagedSkillBundleRoot(targetDir, relPath);
        kind = managedRoot ? "unlinkDir" : "addDir";
        relPath = candidateRoot;
        isDir = true;
        oldPath = null;
      }
    } else if (findManagedSkillBundleRoot(targetDir, relPath)) {
      return;
    }

    const res = coalescer.recordEvent(kind, relPath, isDir, oldPath ?? undefined);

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
      awaitWriteFinish: {
        stabilityThreshold: 150,
        pollInterval: 50,
      },
    });
    let resolveReady!: () => void;
    let readySettled = false;
    let readyError: unknown = null;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const markReady = () => {
      if (readySettled) return;
      readySettled = true;
      resolveReady();
    };
    const failReady = (error: unknown) => {
      if (readySettled) return;
      readySettled = true;
      readyError = error;
      resolveReady();
    };
    watcher.once("ready", () => {
      resolveCoverage();
      void engine.initialize().then(markReady, (err) => {
        logger.logError("Failed to initialize incremental tree engine", err);
        failReady(err);
      });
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
        rejectCoverage(err);
        failReady(err);
        if (e.code === "UNKNOWN" || e.code === "ENOENT") return;
        logger.logError("Chokidar internal error", err);
      });

    const handle: WatcherHandle = {
      backend: "chokidar",
      ready: async () => {
        await readyPromise;
        if (readyError) throw readyError;
      },
      isCoverageUncertain: () => Boolean(readyError),
      close: async () => {
        if (activeWatcherHandles.get(watcherKey) === handle) activeWatcherHandles.delete(watcherKey);
        if (lastActiveWatcherKey === watcherKey) lastActiveWatcherKey = null;
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        coalescer.clear();
        snapshotManager.removeEngine(engine.projectId);
        logger.logStop("chokidar");
        rejectCoverage(new Error("Watcher closed before coverage was established"));
        markReady();
        await watcher.close();
        await options?.onClose?.();
      },
      getMetrics: () => coalescer.getMetrics(),
      getLogger: () => logger,
      flushNow: () => flush(),
      getEngine: () => engine,
    };

    activeWatcherHandles.set(watcherKey, handle);
    lastActiveWatcherKey = watcherKey;
    return handle;
  };

  // ─── Rust Native Watcher ───────────────────────────────────────────────────
  if (!options?.forceChokidar && isCoreAvailable()) {
    logger.logStart("rust", targetDir);

    let closed = false;
    let nativeWatcher: NativeWatcher | null = null;
    let fallbackHandle: WatcherHandle | null = null;
    let coverageUncertain = false;

    const stopNative = async (nw: NativeWatcher | null) => {
      if (!nw) return;
      try {
        if (typeof nw.stopAsync === "function") {
          await nw.stopAsync();
        } else {
          nw.stop();
        }
      } catch (err) {
        logger.logError("Error stopping Rust native watcher", err);
      }
    };

    const nativeStartPromise = startProjectWatcherAsync(
      targetDir,
      { respectGitignore: true },
      (event: WatchEvent) => {
        if (closed) return;
        if (event.kind === "rescan") {
          coverageUncertain = true;
        }
        handleIncomingEvent(
          event.kind,
          event.path,
          event.isDir,
          "rust",
          event.message,
          event.oldPath
        );
      }
    );

    // Offload native watch registration off the Node.js event loop, and start the
    // baseline scan only after continuous coverage exists; incoming events during
    // initialization are buffered by IncrementalTreeEngine.
    const initialization = (async () => {
      try {
        const nw = await nativeStartPromise;
        if (closed) {
          rejectCoverage(new Error("Watcher closed before coverage was established"));
          await stopNative(nw);
          return;
        }
        nativeWatcher = nw;
        if (nw.isRescanNeeded?.()) {
          coverageUncertain = true;
          handleIncomingEvent(
            "rescan",
            "",
            false,
            "rust",
            "Native watcher reported incomplete initial coverage"
          );
        }
        resolveCoverage();
        await engine.initialize();
      } catch (err) {
        if (closed) return;
        if (!fs.existsSync(targetDir)) {
          coverageUncertain = true;
          rejectCoverage(err);
          throw err;
        }
        logger.logError("Failed to initialize Rust watcher, falling back to Chokidar", err);
        try {
          fallbackHandle = startChokidar();
          await fallbackHandle.ready();
        } catch (fallbackErr) {
          coverageUncertain = true;
          rejectCoverage(fallbackErr);
          throw fallbackErr;
        }
      }
    })();

    const handle: WatcherHandle = {
      backend: "rust",
      ready: async () => {
        await initialization;
      },
      isCoverageUncertain: () =>
        coverageUncertain ||
        Boolean(nativeWatcher?.isRescanNeeded?.()) ||
        Boolean(fallbackHandle?.isCoverageUncertain?.()),
      close: async () => {
        if (closed) return;
        closed = true;
        rejectCoverage(new Error("Watcher closed before coverage was established"));
        if (activeWatcherHandles.get(watcherKey) === handle) activeWatcherHandles.delete(watcherKey);
        if (lastActiveWatcherKey === watcherKey) lastActiveWatcherKey = null;
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        coalescer.clear();
        snapshotManager.removeEngine(engine.projectId);
        logger.logStop("rust");

        if (fallbackHandle) {
          await fallbackHandle.close();
          fallbackHandle = null;
          return;
        }

        const nw = nativeWatcher ?? (await nativeStartPromise.catch(() => null));
        nativeWatcher = null;
        await stopNative(nw);
        await options?.onClose?.();
      },
      getMetrics: () => fallbackHandle?.getMetrics() ?? coalescer.getMetrics(),
      getLogger: () => fallbackHandle?.getLogger() ?? logger,
      flushNow: () => {
        if (fallbackHandle) {
          fallbackHandle.flushNow();
        } else {
          flush();
        }
      },
      getEngine: () => fallbackHandle?.getEngine() ?? engine,
    };

    activeWatcherHandles.set(watcherKey, handle);
    lastActiveWatcherKey = watcherKey;
    return handle;
  }

  return startChokidar();
};
