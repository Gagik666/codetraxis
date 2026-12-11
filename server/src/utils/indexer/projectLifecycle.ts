import fs from "node:fs";
import path from "node:path";
import type { Server } from "node:http";
import { isCoreAvailable } from "../../native/codetraxisCore";
import { snapshotManager } from "../tree/snapshotManager";
import type { ProjectTreeSnapshot } from "../tree/projectTreeSnapshot";
import {
  startWatcher,
  stopWatcher,
  type WatcherHandle,
  type WatcherOptions,
} from "../watcher/watcherService";
import {
  IndexPipelineManager,
  type PipelineManagerOptions,
} from "./indexPipelineManager";
import { WatcherInvalidationAdapter } from "./watcherInvalidationAdapter";
import { createProjectDiscoveryStage } from "./stages/projectDiscoveryStage";
import { createFileClassificationStage } from "./stages/fileClassificationStage";
import { createSourceParsingStage } from "./stages/sourceParsingStage";
import { createSymbolIndexStage } from "./stages/symbolIndexStage";
import { createLiteralIndexStage } from "./stages/literalIndexStage";
import { createDependencyIndexStage } from "./stages/dependencyIndexStage";
import { createProjectGraphStage } from "./stages/projectGraphStage";
import { createReferenceIndexStage } from "./stages/referenceIndexStage";
import { createKnowledgeIndexStage } from "./stages/knowledgeIndexStage";
import {
  ProjectGraphQueryService,
  createProjectGraphQueryService,
} from "./graph/projectGraphQuery";
import {
  ProjectKnowledgeService,
  createProjectKnowledgeService,
} from "./knowledge/contextBuilder";
import type { ProjectPipelineStatus } from "./stageTypes";

export interface ManagedProjectHandle {
  projectRoot: string;
  canonicalRoot: string;
  watcherHandle: WatcherHandle;
  startupPromise: Promise<ProjectPipelineStatus | null>;
  close(): Promise<void>;
}

export interface OpenProjectDescriptor {
  projectRoot: string;
  canonicalRoot: string;
  projectName: string;
  projectId: string | null;
  runtimeProjectId: string | null;
}

/**
 * Coordinates the production project lifecycle:
 * opens/watches a target directory, connects WatcherInvalidationAdapter -> IndexPipelineManager,
 * registers Project Discovery, and cleans up subscriptions and SQLite connections on close/shutdown.
 */
export class ProjectLifecycleController {
  public readonly pipelineManager: IndexPipelineManager;
  public readonly watcherAdapter: WatcherInvalidationAdapter;
  private readonly openHandles = new Map<string, ManagedProjectHandle>();
  private readonly snapshotsByCanonical = new Map<string, () => ProjectTreeSnapshot | null>();
  private readonly knowledgeServices = new Map<string, ProjectKnowledgeService>();
  private readonly projectClosedListeners = new Set<(canonicalRoot: string) => void>();

  public onProjectClosed(listener: (canonicalRoot: string) => void): () => void {
    this.projectClosedListeners.add(listener);
    return () => {
      this.projectClosedListeners.delete(listener);
    };
  }

  public listOpenProjects(): OpenProjectDescriptor[] {
    const out: OpenProjectDescriptor[] = [];
    for (const [canonicalRoot, handle] of this.openHandles.entries()) {
      let projectId: string | null = null;
      let runtimeProjectId: string | null = handle.watcherHandle.getEngine()?.projectId ?? null;
      try {
        const status = this.pipelineManager.getProjectPipelineStatus(canonicalRoot);
        projectId = status.projectId;
        if (status.runtimeProjectId) {
          runtimeProjectId = status.runtimeProjectId;
        }
      } catch {
        // Pipeline startup may still be settling or native core may be unavailable.
      }
      out.push({
        projectRoot: handle.projectRoot,
        canonicalRoot,
        projectName: path.basename(canonicalRoot) || canonicalRoot,
        projectId,
        runtimeProjectId,
      });
    }
    return out;
  }

  constructor(options: PipelineManagerOptions = {}) {
    this.pipelineManager = new IndexPipelineManager(options);
    this.watcherAdapter = new WatcherInvalidationAdapter(this.pipelineManager, {
      coalesceMs: 100,
      autoSchedule: true,
    });

    this.pipelineManager.registerStages([
      createProjectDiscoveryStage({
        getSnapshot: (canonicalRoot) => this.snapshotsByCanonical.get(canonicalRoot)?.() ?? null,
      }),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
      createLiteralIndexStage(),
      createDependencyIndexStage(),
      createReferenceIndexStage(),
      createProjectGraphStage(),
      createKnowledgeIndexStage(),
    ]);
  }

  public getProjectGraph(targetDir: string): ProjectGraphQueryService {
    const resolved = path.resolve(targetDir);
    const canonicalRoot = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
    return createProjectGraphQueryService(canonicalRoot);
  }

  public getKnowledgeService(targetDir: string): ProjectKnowledgeService {
    const resolved = path.resolve(targetDir);
    const canonicalRoot = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
    let service = this.knowledgeServices.get(canonicalRoot);
    if (!service) {
      service = createProjectKnowledgeService(canonicalRoot, this.pipelineManager);
      this.knowledgeServices.set(canonicalRoot, service);
    }
    return service;
  }

  public async openProject(
    targetDir: string,
    httpServer?: Server,
    watcherOptions?: WatcherOptions & { dataDir?: string }
  ): Promise<ManagedProjectHandle> {
    const resolved = path.resolve(targetDir);
    const canonicalRoot = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;

    const existing = this.openHandles.get(canonicalRoot);
    if (existing) {
      return existing;
    }

    let closed = false;
    let watcherRef: WatcherHandle | null = null;
    let startupPromiseRef: Promise<ProjectPipelineStatus | null> | null = null;

    const watcherHandle = startWatcher(resolved, httpServer, {
      ...watcherOptions,
      onEventsFlushed: (summary, dir, revision) => {
        if (closed || !isCoreAvailable()) return;
        const dispatch = () =>
          void this.watcherAdapter
            .recordFlushSummary(dir, summary, revision)
            .catch(() => {});
        if (startupPromiseRef) {
          void startupPromiseRef.then(dispatch, () => {});
        } else {
          dispatch();
        }
        watcherOptions?.onEventsFlushed?.(summary, dir, revision);
      },
      onClose: async () => {
        this.snapshotsByCanonical.delete(canonicalRoot);
        this.openHandles.delete(canonicalRoot);
        this.knowledgeServices.get(canonicalRoot)?.clearCaches();
        this.knowledgeServices.delete(canonicalRoot);
        for (const listener of this.projectClosedListeners) {
          try {
            listener(canonicalRoot);
          } catch {
            // Ignore listener cleanup errors during shutdown.
          }
        }
        await watcherOptions?.onClose?.();
      },
    });
    watcherRef = watcherHandle;

    const engine = watcherHandle.getEngine();
    if (engine) {
      this.snapshotsByCanonical.set(canonicalRoot, () => engine.getSnapshot());
    }

    const startupPromise = (async (): Promise<ProjectPipelineStatus | null> => {
      if (!isCoreAvailable()) {
        // Native module unavailable -> keep filesystem viewing functional without persistent SQLite index.
        return null;
      }

      await watcherHandle.ready();

      if (watcherHandle.isCoverageUncertain?.()) {
        throw new Error(
          `Watcher coverage is incomplete or uncertain for ${canonicalRoot}; refusing to publish index as ready.`
        );
      }

      if (engine) {
        await engine.initialize();
      }

      if (closed) return null;

      return this.pipelineManager.startProjectIndexing(canonicalRoot, {
        dataDir: watcherOptions?.dataDir,
        runtimeProjectId: engine?.projectId,
        revision: engine?.getRevision() || 1,
        autoSchedule: true,
      });
    })();
    startupPromiseRef = startupPromise;

    const handle: ManagedProjectHandle = {
      projectRoot: resolved,
      canonicalRoot,
      watcherHandle,
      startupPromise,
      close: async () => {
        if (closed) return;
        closed = true;
        this.snapshotsByCanonical.delete(canonicalRoot);
        this.openHandles.delete(canonicalRoot);
        this.knowledgeServices.get(canonicalRoot)?.clearCaches();
        this.knowledgeServices.delete(canonicalRoot);

        // Wait briefly for in-flight startup to finish before shutting down cleanly
        await startupPromise.catch(() => null);

        if (watcherRef) {
          await watcherRef.close();
          watcherRef = null;
        }
        if (engine) {
          snapshotManager.removeEngine(engine.projectId);
        }
        await this.watcherAdapter.flushProject(canonicalRoot).catch(() => {});
        if (isCoreAvailable()) {
          await this.pipelineManager.closeProject(canonicalRoot).catch(() => {});
        }
        for (const listener of this.projectClosedListeners) {
          try {
            listener(canonicalRoot);
          } catch {
            // Ignore listener cleanup errors during close.
          }
        }
      },
    };

    this.openHandles.set(canonicalRoot, handle);
    return handle;
  }

  public async shutdown(): Promise<void> {
    const handles = Array.from(this.openHandles.values());
    for (const h of handles) {
      await h.close();
    }
    for (const svc of this.knowledgeServices.values()) {
      svc.clearCaches();
    }
    this.knowledgeServices.clear();
    this.watcherAdapter.dispose();
    await stopWatcher();
    await this.pipelineManager.shutdownPipeline({ mode: "cancel" });
  }
}

let sharedLifecycleController: ProjectLifecycleController | null = null;

export function getProductionLifecycleController(): ProjectLifecycleController {
  if (!sharedLifecycleController) {
    sharedLifecycleController = new ProjectLifecycleController();
  }
  return sharedLifecycleController;
}
