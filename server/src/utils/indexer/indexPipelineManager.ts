import fs from "node:fs";
import path from "node:path";
import type { StageStateRecord, StageStatus } from "../../native/codetraxisCore";
import {
  DEFAULT_RESOURCE_CONFIG,
  ResourceLimiter,
  type ResourceBudgetConfig,
  type StageSlotLease,
} from "./resourceLimiter";
import {
  IncompleteInputError,
  IndexerError,
  ResourceBudgetError,
  StageCancelledError,
} from "./stageErrors";
import {
  computeStageInputFingerprint,
  createEmptyInvalidationScope,
  evaluateStageChanges,
  mergeInvalidationScopes,
} from "./stageInvalidation";
import { StageRegistry } from "./stageRegistry";
import { StageScheduler, type QueuedStageJob } from "./stageScheduler";
import { StageStateRepository } from "./stageStateRepository";
import type {
  ChangeEventInput,
  GlobalPipelineDiagnostics,
  IndexStage,
  IndexStageContext,
  IndexingLifecycleEvent,
  InvalidateChangeOptions,
  InvalidationScope,
  ProjectIndexingSnapshot,
  ProjectPipelineStatus,
  ProjectStageDiagnostic,
  ShutdownPipelineOptions,
  StartProjectOptions,
  UpstreamStageOutput,
} from "./stageTypes";
import {
  buildLifecycleEventFromSnapshot,
  buildProjectIndexingSnapshot,
  normalizeProgressCounters,
  type StageRuntimeMeta,
} from "./indexingStatusHelpers";

interface RunningStageExecution {
  stageId: string;
  generation: number;
  inputRevision: number;
  inputFingerprint: string;
  controller: AbortController;
  lease: StageSlotLease;
  startedAtMs: number;
  promise: Promise<void>;
}

interface ProjectPipelineState {
  projectId: string;
  canonicalRoot: string;
  runtimeProjectId: string | null;
  currentRevision: number;
  paused: boolean;
  closing: boolean;
  stageStates: Map<string, StageStateRecord>;
  pendingScopes: Map<string, InvalidationScope>;
  stageGenerations: Map<string, number>;
  inFlightTransitions: Map<string, number>;
  uncertainStages: Set<string>;
  runningStages: Map<string, RunningStageExecution>;
  relevantPathsByStage: Map<string, Set<string>>;
  stageRuntimeMeta: Map<string, StageRuntimeMeta>;
  eventSequence: number;
  isInitialIndexing: boolean;
  reusedExistingIndex: boolean;
  recoveredFromInterruption: boolean;
  startedAtMs: number | null;
  readyAtMs: number | null;
  lastCompletedStage: string | null;
  totalExecutionMs: number;
  lastError: string | null;
}

const PROGRESS_THROTTLE_MS = 250;

export interface PipelineManagerOptions {
  dataDir?: string;
  resourceConfig?: Partial<ResourceBudgetConfig>;
}

export class IndexPipelineManager {
  public readonly registry: StageRegistry;
  public readonly limiter: ResourceLimiter;
  public readonly repository: StageStateRepository;
  public readonly scheduler: StageScheduler;

  private readonly defaultDataDir?: string;
  private readonly projects = new Map<string, ProjectPipelineState>();
  private readonly pathAliases = new Map<string, string>();
  private readonly lifecycleLocks = new Map<string, Promise<unknown>>();
  private readonly lifecycleListeners = new Set<(event: IndexingLifecycleEvent) => void>();
  private isShuttingDown = false;

  public onLifecycleEvent(listener: (event: IndexingLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => {
      this.lifecycleListeners.delete(listener);
    };
  }

  public getProjectIndexingSnapshot(projectRootOrId: string): ProjectIndexingSnapshot | null {
    for (const p of this.projects.values()) {
      if (
        p.canonicalRoot === projectRootOrId ||
        p.projectId === projectRootOrId ||
        p.runtimeProjectId === projectRootOrId
      ) {
        return this.buildSnapshotForProject(p);
      }
    }
    try {
      const resolved = this.resolveOpenProject(projectRootOrId);
      return this.buildSnapshotForProject(resolved);
    } catch {
      return null;
    }
  }

  private buildSnapshotForProject(project: ProjectPipelineState): ProjectIndexingSnapshot {
    const pipelineStatus = this.buildProjectStatus(project);
    return buildProjectIndexingSnapshot({
      projectId: project.runtimeProjectId ?? project.projectId,
      storageProjectId: project.projectId,
      canonicalRoot: project.canonicalRoot,
      pipelineStatus,
      eventSequence: project.eventSequence,
      isInitialIndexing: project.isInitialIndexing,
      reusedExistingIndex: project.reusedExistingIndex,
      recoveredFromInterruption: project.recoveredFromInterruption,
      startedAtMs: project.startedAtMs,
      readyAtMs: project.readyAtMs,
      stageMetaByStageId: project.stageRuntimeMeta,
    });
  }

  private emitLifecycleEvent(
    project: ProjectPipelineState,
    type: IndexingLifecycleEvent["type"],
    options: { stageId?: string; message?: string } = {}
  ): void {
    if (this.lifecycleListeners.size === 0) {
      project.eventSequence += 1;
      return;
    }
    project.eventSequence += 1;
    const snapshot = this.buildSnapshotForProject(project);
    const event = buildLifecycleEventFromSnapshot({
      type,
      snapshot,
      stageId: options.stageId,
      message: options.message,
    });
    for (const listener of this.lifecycleListeners) {
      try {
        listener(event);
      } catch {
        // Never allow observer errors to disrupt pipeline scheduling or persistence.
      }
    }
  }

  private getOrCreateStageMeta(project: ProjectPipelineState, stageId: string): StageRuntimeMeta {
    let meta = project.stageRuntimeMeta.get(stageId);
    if (!meta) {
      meta = {
        isIncremental: false,
        reusedOnRestart: false,
        recoveredFromCrash: false,
        liveProgress: null,
      };
      project.stageRuntimeMeta.set(stageId, meta);
    }
    return meta;
  }

  constructor(options: PipelineManagerOptions = {}) {
    this.defaultDataDir = options.dataDir;
    this.registry = new StageRegistry();
    this.limiter = new ResourceLimiter({
      ...DEFAULT_RESOURCE_CONFIG,
      ...options.resourceConfig,
    });
    this.repository = new StageStateRepository(this.limiter);
    this.scheduler = new StageScheduler(this.limiter);
  }

  public registerStage(stage: IndexStage): void {
    this.registry.registerStage(stage);
  }

  public registerStages(stages: IndexStage[]): void {
    this.registry.registerStages(stages);
  }

  public getRegisteredStages(): IndexStage[] {
    return this.registry.getRegisteredStages();
  }

  private resolveOpenProject(projectRoot: string): ProjectPipelineState {
    const direct = this.projects.get(projectRoot);
    if (direct) return direct;

    const mapped = this.pathAliases.get(projectRoot);
    if (mapped && this.projects.has(mapped)) {
      return this.projects.get(mapped)!;
    }

    try {
      const canonical = fs.realpathSync(path.resolve(projectRoot));
      const found = this.projects.get(canonical);
      if (found) {
        this.pathAliases.set(projectRoot, canonical);
        return found;
      }
    } catch {
      // Fall through to error below
    }

    throw new IndexerError(
      "PROJECT_NOT_INITIALIZED",
      `Pipeline is not initialized for project '${projectRoot}'. Call startProjectIndexing() first.`
    );
  }

  private withProjectLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const cleanup = next.then(
      () => {
        if (this.lifecycleLocks.get(key) === cleanup) {
          this.lifecycleLocks.delete(key);
        }
      },
      () => {
        if (this.lifecycleLocks.get(key) === cleanup) {
          this.lifecycleLocks.delete(key);
        }
      }
    );
    this.lifecycleLocks.set(key, cleanup);
    return next;
  }

  private bumpStageGeneration(project: ProjectPipelineState, stageId: string): number {
    const next = (project.stageGenerations.get(stageId) ?? 0) + 1;
    project.stageGenerations.set(stageId, next);
    return next;
  }

  private getStageGeneration(project: ProjectPipelineState, stageId: string): number {
    return project.stageGenerations.get(stageId) ?? 0;
  }

  /**
   * Synchronous reference-counted publication barrier for stage transitions.
   * Must be acquired BEFORE any asynchronous SQLite persistence begins so queries
   * cannot observe a stale in-memory "completed" status across the commit/publication gap.
   */
  private beginStageTransition(
    project: ProjectPipelineState,
    stageIds: readonly string[]
  ): () => void {
    const unique = Array.from(new Set(stageIds));
    for (const id of unique) {
      project.inFlightTransitions.set(id, (project.inFlightTransitions.get(id) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of unique) {
        const next = (project.inFlightTransitions.get(id) ?? 1) - 1;
        if (next <= 0) {
          project.inFlightTransitions.delete(id);
        } else {
          project.inFlightTransitions.set(id, next);
        }
      }
    };
  }

  private markStagesUncertain(
    project: ProjectPipelineState,
    stageIds: readonly string[]
  ): void {
    for (const id of stageIds) {
      project.uncertainStages.add(id);
    }
  }

  private buildUpstreamOutputs(
    project: ProjectPipelineState,
    stage: IndexStage
  ): Map<string, UpstreamStageOutput> {
    const out = new Map<string, UpstreamStageOutput>();
    for (const depId of stage.dependencies) {
      const depState = project.stageStates.get(depId);
      if (depState) {
        out.set(depId, {
          stageId: depId,
          stageVersion: depState.stageVersion,
          outputRevision: depState.outputRevision,
          inputFingerprint: depState.inputFingerprint,
          checkpointMeta: depState.checkpointMeta ?? null,
        });
      }
    }
    return out;
  }

  private async collectRelevantHashes(
    project: ProjectPipelineState,
    stage: IndexStage
  ): Promise<Map<string, string | null>> {
    const map = new Map<string, string | null>();
    const paths = new Set<string>();

    if (stage.invalidationPolicy?.watchedFiles) {
      for (const wf of stage.invalidationPolicy.watchedFiles) {
        paths.add(wf);
      }
    }

    if (paths.size > 0) {
      // Read in bounded batches (<= 5,000 paths per Phase 5.1 NAPI cap)
      const allPaths = Array.from(paths).slice(0, 5_000);
      const lookup = await this.repository.getFilesByPaths(project.canonicalRoot, allPaths);
      for (const rec of lookup.records) {
        const hashToken = rec.contentHash
          ? rec.contentHash
          : `${rec.entryType}:${rec.sizeBytes}:${rec.lastObservedRevision}`;
        map.set(rec.relativePath, hashToken);
      }
      for (const missing of lookup.missingPaths) {
        map.set(missing, null);
      }
    }

    if (stage.invalidationPolicy?.watchedExtensions) {
      for (const ext of stage.invalidationPolicy.watchedExtensions.slice(0, 16)) {
        const rows = await this.repository.getFilesByExtension(project.canonicalRoot, ext, {
          limit: 1000,
          offset: 0,
        });
        for (const rec of rows) {
          const hashToken = rec.contentHash
            ? rec.contentHash
            : `${rec.entryType}:${rec.sizeBytes}:${rec.lastObservedRevision}`;
          map.set(rec.relativePath, hashToken);
        }
      }
    }

    return map;
  }

  private async computeStageFingerprint(
    project: ProjectPipelineState,
    stage: IndexStage
  ): Promise<string> {
    const upstreamOutputs = this.buildUpstreamOutputs(project, stage);
    const relevantFileHashes = await this.collectRelevantHashes(project, stage);
    const scope =
      project.pendingScopes.get(stage.id) ?? createEmptyInvalidationScope();

    return computeStageInputFingerprint(stage, {
      projectId: project.projectId,
      canonicalRoot: project.canonicalRoot,
      inputRevision: project.currentRevision,
      upstreamOutputs,
      relevantFileHashes,
      invalidationScope: scope,
    });
  }

  private buildPendingStageInput(
    stage: IndexStage,
    existing: StageStateRecord | undefined,
    overrides: Partial<{
      inputRevision: number;
      inputFingerprint: string;
      outputRevision: number;
      status: StageStatus;
      startedAtMs: number | null;
      completedAtMs: number | null;
      errorInfo: string | null;
      retryCount: number;
      invalidationReason: string | null;
      checkpointMeta: string | null;
    }>
  ) {
    return {
      stageId: stage.id,
      stageVersion: stage.version,
      inputRevision: overrides.inputRevision ?? existing?.inputRevision ?? 0,
      inputFingerprint:
        overrides.inputFingerprint ?? existing?.inputFingerprint ?? "",
      outputRevision: overrides.outputRevision ?? existing?.outputRevision ?? 0,
      status: overrides.status ?? existing?.status ?? "pending",
      startedAtMs:
        overrides.startedAtMs !== undefined
          ? overrides.startedAtMs
          : (existing?.startedAtMs ?? null),
      completedAtMs:
        overrides.completedAtMs !== undefined
          ? overrides.completedAtMs
          : (existing?.completedAtMs ?? null),
      errorInfo:
        overrides.errorInfo !== undefined
          ? overrides.errorInfo
          : (existing?.errorInfo ?? null),
      retryCount: overrides.retryCount ?? existing?.retryCount ?? 0,
      invalidationReason:
        overrides.invalidationReason !== undefined
          ? overrides.invalidationReason
          : (existing?.invalidationReason ?? null),
      checkpointMeta:
        overrides.checkpointMeta !== undefined
          ? overrides.checkpointMeta
          : (existing?.checkpointMeta ?? null),
    };
  }

  /**
   * Opens storage (or reuses an open project handle), recovers any interrupted stages,
   * validates version/fingerprint alignment across the DAG, and schedules eligible work.
   */
  public async startProjectIndexing(
    projectRoot: string,
    options: StartProjectOptions = {}
  ): Promise<ProjectPipelineStatus> {
    if (this.isShuttingDown) {
      throw new IndexerError(
        "PIPELINE_SHUTTING_DOWN",
        "Pipeline is shutting down and not accepting new project work"
      );
    }

    const resolvedInput = path.resolve(projectRoot);
    return this.withProjectLock(resolvedInput, async () => {
      const storageInfo = await this.repository.openProject(resolvedInput, {
        dataDir: options.dataDir ?? this.defaultDataDir,
      });

      const canonicalRoot = storageInfo.canonicalRoot;
      this.pathAliases.set(projectRoot, canonicalRoot);
      this.pathAliases.set(resolvedInput, canonicalRoot);

      let project = this.projects.get(canonicalRoot);
      if (!project) {
        if (this.projects.size >= this.limiter.config.maxActiveProjects) {
          throw new ResourceBudgetError(
            `Max active indexed projects limit (${this.limiter.config.maxActiveProjects}) reached`
          );
        }

        project = {
          projectId: storageInfo.projectId,
          canonicalRoot,
          runtimeProjectId: options.runtimeProjectId ?? null,
          currentRevision: options.revision ?? 1,
          paused: false,
          closing: false,
          stageStates: new Map(),
          pendingScopes: new Map(),
          stageGenerations: new Map(),
          inFlightTransitions: new Map(),
          uncertainStages: new Set(),
          runningStages: new Map(),
          relevantPathsByStage: new Map(),
          stageRuntimeMeta: new Map(),
          eventSequence: 0,
          isInitialIndexing: true,
          reusedExistingIndex: false,
          recoveredFromInterruption: false,
          startedAtMs: Date.now(),
          readyAtMs: null,
          lastCompletedStage: null,
          totalExecutionMs: 0,
          lastError: null,
        };
        this.projects.set(canonicalRoot, project);
      } else {
        project.closing = false;
        if (options.runtimeProjectId) {
          project.runtimeProjectId = options.runtimeProjectId;
        }
        if (options.revision !== undefined && options.revision > project.currentRevision) {
          project.currentRevision = options.revision;
        }
      }

      await this.recoverProjectStateInternal(project);

      if (options.autoSchedule !== false) {
        const targetIds = options.stageIds
          ? this.expandAncestorsForStages(options.stageIds)
          : Array.from(this.registry.getGraph().getTopologicalOrder());
        await this.enqueueEligibleStages(project, targetIds, "project startup / stale recovery");
        this.pumpScheduler();
      }

      const snap = this.buildSnapshotForProject(project);
      if (snap.overallStatus === "ready") {
        this.emitLifecycleEvent(project, "indexing_ready", {
          message: project.reusedExistingIndex ? "Existing index reused" : "Project indexed successfully",
        });
      } else if (snap.overallStatus === "indexing") {
        this.emitLifecycleEvent(project, "indexing_started", {
          message: "Project indexing started",
        });
      } else if (snap.overallStatus === "updating") {
        this.emitLifecycleEvent(project, "indexing_updated", {
          message: project.recoveredFromInterruption
            ? "Indexing resumed after restart"
            : "Updating index",
        });
      }

      return this.buildProjectStatus(project);
    });
  }

  private expandAncestorsForStages(stageIds: string[]): string[] {
    const graph = this.registry.getGraph();
    const needed = new Set<string>();
    for (const id of stageIds) {
      this.registry.requireStage(id);
      for (const anc of graph.getAncestorsInclusive(id)) {
        needed.add(anc);
      }
    }
    return graph.getTopologicalOrder().filter((id) => needed.has(id));
  }

  public async recoverProjectState(projectRoot: string): Promise<ProjectPipelineStatus> {
    const project = this.resolveOpenProject(projectRoot);
    await this.recoverProjectStateInternal(project);
    return this.buildProjectStatus(project);
  }

  /**
   * Loads SQLite stage state, detects interrupted running/queued tasks from crashes,
   * validates stage versions and deterministic fingerprints, and reuses unchanged completed stages.
   */
  private async recoverProjectStateInternal(project: ProjectPipelineState): Promise<void> {
    const graph = this.registry.getGraph();
    const registeredIds = graph.getTopologicalOrder();
    const releaseTransition = this.beginStageTransition(project, registeredIds);
    try {
      const persisted = await this.repository.listStageStates(project.canonicalRoot);
      project.stageStates.clear();
      for (const rec of persisted) {
        project.stageStates.set(rec.stageId, rec);
        if (rec.inputRevision > project.currentRevision) {
          project.currentRevision = rec.inputRevision;
        }
      }

      const updates = [];
      const invalidatedSet = new Set<string>();
      const failedUpstreamSet = new Set<string>();
      let filesystemSnapshotChanged = false;

      for (const stageId of registeredIds) {
        const stage = this.registry.requireStage(stageId);
        const existing = project.stageStates.get(stageId);

        // Check if an upstream dependency was invalidated, failed, or not yet completed
        let blockedReason: string | null = null;
        let staleUpstreamReason: string | null = null;
        for (const depId of stage.dependencies) {
          if (failedUpstreamSet.has(depId)) {
            blockedReason = `Blocked by failed prerequisite '${depId}'`;
            break;
          }
          const depState = project.stageStates.get(depId);
          if (invalidatedSet.has(depId) || depState?.status !== "completed") {
            staleUpstreamReason = `Upstream dependency '${depId}' is not completed`;
          }
        }

        if (blockedReason) {
          failedUpstreamSet.add(stageId);
          if (!existing || existing.status !== "blocked") {
            updates.push(
              this.buildPendingStageInput(stage, existing, {
                status: "blocked",
                invalidationReason: blockedReason,
              })
            );
          }
          continue;
        }

        // Interrupted running or queued stage from an abrupt termination must never look completed.
        if (existing?.status === "running" || existing?.status === "queued") {
          invalidatedSet.add(stageId);
          project.recoveredFromInterruption = true;
          const meta = this.getOrCreateStageMeta(project, stageId);
          meta.recoveredFromCrash = true;
          const reason =
            existing.status === "running"
              ? "Interrupted while running before completion commit"
              : "Interrupted while queued before execution";
          updates.push(
            this.buildPendingStageInput(stage, existing, {
              status: "stale",
              invalidationReason: reason,
            })
          );
          continue;
        }

        if (existing?.status === "failed") {
          failedUpstreamSet.add(stageId);
          project.lastError = existing.errorInfo ?? project.lastError;
          continue;
        }

        if (staleUpstreamReason) {
          invalidatedSet.add(stageId);
          if (!existing || existing.status === "completed") {
            updates.push(
              this.buildPendingStageInput(stage, existing, {
                status: "stale",
                invalidationReason: staleUpstreamReason,
              })
            );
          }
          continue;
        }

        if (!existing) {
          invalidatedSet.add(stageId);
          const fp = await this.computeStageFingerprint(project, stage);
          updates.push(
            this.buildPendingStageInput(stage, undefined, {
              inputRevision: project.currentRevision,
              inputFingerprint: fp,
              outputRevision: 0,
              status: "pending",
            })
          );
          continue;
        }

        if (existing.stageVersion !== stage.version) {
          invalidatedSet.add(stageId);
          const fp = await this.computeStageFingerprint(project, stage);
          updates.push(
            this.buildPendingStageInput(stage, existing, {
              inputRevision: project.currentRevision,
              inputFingerprint: fp,
              status: "stale",
              invalidationReason: `Stage version changed (${existing.stageVersion} -> ${stage.version})`,
            })
          );
          continue;
        }

        if (existing.status === "completed") {
          const expectedFp = await this.computeStageFingerprint(project, stage);
          if (existing.inputFingerprint !== expectedFp) {
            invalidatedSet.add(stageId);
            if (stageId === "project-discovery") {
              filesystemSnapshotChanged = true;
            }
            updates.push(
              this.buildPendingStageInput(stage, existing, {
                inputRevision: project.currentRevision,
                inputFingerprint: expectedFp,
                status: "stale",
                invalidationReason: "Input fingerprint changed",
              })
            );
          } else {
            // Stage is valid and unchanged: reuse completed state cleanly!
            project.lastCompletedStage = stageId;
            project.reusedExistingIndex = true;
            const meta = this.getOrCreateStageMeta(project, stageId);
            meta.reusedOnRestart = true;
          }
        } else {
          // pending, stale, cancelled -> eligible to run
          invalidatedSet.add(stageId);
        }
      }

      if (filesystemSnapshotChanged) {
        project.currentRevision += 1;
      }

      if (updates.length > 0) {
        const saved = await this.repository.saveStageStatesBatch(
          project.canonicalRoot,
          updates
        );
        for (const rec of saved) {
          project.stageStates.set(rec.stageId, rec);
        }
      }

      project.uncertainStages.clear();

      // Determine whether this project already had persisted index work or is indexing for the first time.
      const anyPriorOutput = registeredIds.some((id) => (project.stageStates.get(id)?.outputRevision ?? 0) > 0);
      project.isInitialIndexing = !anyPriorOutput;
      const allCompleted =
        registeredIds.length > 0 &&
        registeredIds.every((id) => project.stageStates.get(id)?.status === "completed");
      if (allCompleted) {
        let maxCompleted = 0;
        for (const id of registeredIds) {
          const c = project.stageStates.get(id)?.completedAtMs ?? 0;
          if (c > maxCompleted) maxCompleted = c;
        }
        project.readyAtMs = maxCompleted > 0 ? maxCompleted : Date.now();
      }
    } catch (err) {
      this.markStagesUncertain(project, registeredIds);
      throw err;
    } finally {
      releaseTransition();
    }
  }

  private async enqueueEligibleStages(
    project: ProjectPipelineState,
    orderedStageIds: readonly string[],
    reason: string
  ): Promise<void> {
    if (project.closing || this.isShuttingDown) return;

    const graph = this.registry.getGraph();
    const queuedUpdates = [];

    for (const stageId of orderedStageIds) {
      const stage = this.registry.requireStage(stageId);
      const rec = project.stageStates.get(stageId);
      if (rec && (rec.status === "completed" || rec.status === "running" || rec.status === "blocked")) {
        continue;
      }
      // If a dependency failed, do not enqueue downstream stages.
      const hasFailedDep = stage.dependencies.some(
        (d) => project.stageStates.get(d)?.status === "failed"
      );
      if (hasFailedDep) continue;

      const dagNode = graph.getNode(stageId)!;
      let budget;
      try {
        budget = this.limiter.resolveStageBudget(stage.resourceProfile);
      } catch (err) {
        if (err instanceof ResourceBudgetError) {
          project.lastError = err.message;
          const failedRec = await this.repository.saveStageState(
            project.canonicalRoot,
            this.buildPendingStageInput(stage, rec, {
              status: "failed",
              completedAtMs: Date.now(),
              errorInfo: err.message,
              retryCount: (rec?.retryCount ?? 0) + 1,
            })
          );
          project.stageStates.set(stageId, failedRec);
          await this.markDescendantsBlocked(project, stageId, err.message);
        }
        throw err;
      }
      const res = this.scheduler.enqueue({
        projectId: project.projectId,
        canonicalRoot: project.canonicalRoot,
        stageId,
        priority: stage.priority,
        dagDepth: dagNode.depth,
        budget,
        scope: project.pendingScopes.get(stageId),
        reason,
      });

      if (res.enqueued && rec?.status !== "queued") {
        const nextRec = this.buildPendingStageInput(stage, rec, {
          status: "queued",
          invalidationReason: rec?.invalidationReason ?? reason,
        });
        queuedUpdates.push(nextRec);
      }
    }

    if (queuedUpdates.length > 0) {
      const queuedIds = queuedUpdates.map((u) => u.stageId);
      const capturedGens = new Map(queuedIds.map((id) => [id, this.getStageGeneration(project, id)]));
      const releaseTransition = this.beginStageTransition(project, queuedIds);
      try {
        const saved = await this.repository.saveStageStatesBatch(
          project.canonicalRoot,
          queuedUpdates
        );
        for (const rec of saved) {
          if (this.getStageGeneration(project, rec.stageId) === capturedGens.get(rec.stageId)) {
            project.stageStates.set(rec.stageId, rec);
          }
        }
      } catch (err) {
        this.markStagesUncertain(project, queuedIds);
        throw err;
      } finally {
        releaseTransition();
      }
    }
  }

  public async startStage(
    projectRoot: string,
    stageId: string,
    options: { includeDependencies?: boolean; reason?: string } = {}
  ): Promise<ProjectPipelineStatus> {
    if (this.isShuttingDown) {
      throw new IndexerError(
        "PIPELINE_SHUTTING_DOWN",
        "Pipeline is shutting down"
      );
    }

    const project = this.resolveOpenProject(projectRoot);
    const stage = this.registry.requireStage(stageId);
    const graph = this.registry.getGraph();

    const targetIds =
      options.includeDependencies !== false
        ? graph.getAncestorsInclusive(stage.id)
        : [stage.id];

    // If explicitly triggered for retry from failed/cancelled/uncertain, mark target stale so it executes
    const cur = project.stageStates.get(stageId);
    let extraUnblocked: string[] = [];
    if (
      (cur && (cur.status === "failed" || cur.status === "cancelled")) ||
      project.uncertainStages.has(stageId)
    ) {
      const capturedGen = this.getStageGeneration(project, stageId);
      const releaseTransition = this.beginStageTransition(project, [stageId]);
      try {
        const resetRec = await this.repository.saveStageState(
          project.canonicalRoot,
          this.buildPendingStageInput(stage, cur, {
            status: "stale",
            invalidationReason: options.reason ?? "Manual retry requested",
          })
        );
        if (this.getStageGeneration(project, stageId) === capturedGen) {
          project.stageStates.set(stageId, resetRec);
        }
      } catch (err) {
        this.markStagesUncertain(project, [stageId]);
        throw err;
      } finally {
        releaseTransition();
      }
      // Unblock downstream stages that were blocked solely by this failed stage
      extraUnblocked = await this.unblockDescendants(project, stageId);
    }

    const toQueue = Array.from(new Set([...targetIds, ...extraUnblocked]));
    await this.enqueueEligibleStages(
      project,
      toQueue,
      options.reason ?? `Stage '${stageId}' requested`
    );
    this.pumpScheduler();
    return this.buildProjectStatus(project);
  }

  private async unblockDescendants(
    project: ProjectPipelineState,
    stageId: string
  ): Promise<string[]> {
    const graph = this.registry.getGraph();
    const updates = [];
    const unblockedIds: string[] = [];
    for (const descId of graph.getDescendants(stageId)) {
      const rec = project.stageStates.get(descId);
      if (rec?.status === "blocked") {
        unblockedIds.push(descId);
        const descStage = this.registry.requireStage(descId);
        updates.push(
          this.buildPendingStageInput(descStage, rec, {
            status: "stale",
            invalidationReason: `Prerequisite '${stageId}' retried`,
          })
        );
      }
    }
    if (updates.length > 0) {
      const capturedGens = new Map(
        unblockedIds.map((id) => [id, this.getStageGeneration(project, id)])
      );
      const releaseTransition = this.beginStageTransition(project, unblockedIds);
      try {
        const saved = await this.repository.saveStageStatesBatch(
          project.canonicalRoot,
          updates
        );
        for (const r of saved) {
          if (this.getStageGeneration(project, r.stageId) === capturedGens.get(r.stageId)) {
            project.stageStates.set(r.stageId, r);
          }
        }
      } catch (err) {
        this.markStagesUncertain(project, unblockedIds);
        throw err;
      } finally {
        releaseTransition();
      }
    }
    return unblockedIds;
  }

  public async invalidateStage(
    projectRoot: string,
    stageId: string,
    reason: string = "Manual stage invalidation",
    scope?: InvalidationScope,
    options: { autoSchedule?: boolean } = {}
  ): Promise<ProjectPipelineStatus> {
    const project = this.resolveOpenProject(projectRoot);
    this.registry.requireStage(stageId);

    const graph = this.registry.getGraph();
    const affected = [stageId, ...graph.getDescendants(stageId)];
    const updates = [];

    const capturedGens = new Map<string, number>();
    for (const id of affected) {
      const st = this.registry.requireStage(id);
      const nextGen = this.bumpStageGeneration(project, id);
      capturedGens.set(id, nextGen);

      const running = project.runningStages.get(id);
      if (running) {
        running.controller.abort(
          new StageCancelledError(id, `Invalidated mid-execution: ${reason}`)
        );
      }

      const nextScope = mergeInvalidationScopes(
        project.pendingScopes.get(id),
        scope ?? { fullReset: id === stageId, affectedPaths: [], reasons: [reason] }
      );
      project.pendingScopes.set(id, nextScope);

      const existing = project.stageStates.get(id);
      const effectiveReason =
        id === stageId ? reason : `Upstream stage '${stageId}' invalidated (${reason})`;
      updates.push(
        this.buildPendingStageInput(st, existing, {
          status: "stale",
          invalidationReason: effectiveReason,
        })
      );
    }

    const releaseTransition = this.beginStageTransition(project, affected);
    try {
      const saved = await this.repository.saveStageStatesBatch(
        project.canonicalRoot,
        updates
      );
      for (const rec of saved) {
        if (this.getStageGeneration(project, rec.stageId) === capturedGens.get(rec.stageId)) {
          project.stageStates.set(rec.stageId, rec);
          project.uncertainStages.delete(rec.stageId);
        }
      }
    } catch (err) {
      this.markStagesUncertain(project, affected);
      throw err;
    } finally {
      releaseTransition();
    }

    if (options.autoSchedule) {
      await this.enqueueEligibleStages(project, affected, reason);
      this.pumpScheduler();
    }

    return this.buildProjectStatus(project);
  }

  public async invalidateFromChange(
    projectRoot: string,
    changes: ChangeEventInput[],
    options: InvalidateChangeOptions = {}
  ): Promise<ProjectPipelineStatus> {
    const project = this.resolveOpenProject(projectRoot);
    if (changes.length === 0) {
      return this.buildProjectStatus(project);
    }

    const explicitRevisions: number[] = [];
    if (options.revision !== undefined) {
      explicitRevisions.push(options.revision);
    }
    for (const change of changes) {
      if (change.revision !== undefined) {
        explicitRevisions.push(change.revision);
      }
    }

    if (explicitRevisions.length > 0) {
      // Watcher revisions are authoritative and monotonic. A delayed or duplicate
      // batch must not manufacture a newer project revision.
      project.currentRevision = Math.max(
        project.currentRevision,
        ...explicitRevisions
      );
    } else {
      // Direct callers without a watcher revision still represent a new logical input.
      project.currentRevision += 1;
    }

    const graph = this.registry.getGraph();
    const invalidatedReason = new Map<string, string>();
    const propagatedScopes = new Map<string, InvalidationScope>();
    const invalidatedList: string[] = [];

    for (const stageId of graph.getTopologicalOrder()) {
      const stage = this.registry.requireStage(stageId);

      // Check direct policy match first
      const directDecision = evaluateStageChanges(
        stage,
        project.projectId,
        project.canonicalRoot,
        changes
      );

      // Check whether any upstream dependency was invalidated in this sweep
      const invalidatedDep = stage.dependencies.find((d) => invalidatedReason.has(d));

      if (!directDecision.invalidate && !invalidatedDep) {
        continue;
      }

      const reason = directDecision.invalidate
        ? directDecision.reason!
        : `Upstream stage '${invalidatedDep}' invalidated (${invalidatedReason.get(invalidatedDep!)})`;

      invalidatedReason.set(stageId, reason);
      invalidatedList.push(stageId);

      this.bumpStageGeneration(project, stageId);
      const running = project.runningStages.get(stageId);
      if (running) {
        running.controller.abort(
          new StageCancelledError(stageId, `Superseded by change: ${reason}`)
        );
      }

      let incomingScope: InvalidationScope;
      if (directDecision.invalidate) {
        incomingScope = {
          fullReset: Boolean(directDecision.fullReset),
          affectedPaths: directDecision.affectedPaths ?? [],
          reasons: [reason],
          renames: directDecision.renames ?? [],
        };
      } else {
        const depScope = propagatedScopes.get(invalidatedDep!);
        incomingScope = {
          fullReset: Boolean(depScope?.fullReset),
          affectedPaths: depScope?.affectedPaths ? [...depScope.affectedPaths] : [],
          reasons: [reason],
          renames: depScope?.renames ? [...depScope.renames] : [],
        };
      }
      propagatedScopes.set(stageId, incomingScope);

      project.pendingScopes.set(
        stageId,
        mergeInvalidationScopes(project.pendingScopes.get(stageId), incomingScope)
      );

      if (!incomingScope.fullReset && incomingScope.affectedPaths.length > 0) {
        let tracked = project.relevantPathsByStage.get(stageId);
        if (!tracked) {
          tracked = new Set();
          project.relevantPathsByStage.set(stageId, tracked);
        }
        for (const p of incomingScope.affectedPaths) {
          if (tracked.size < 2_000) {
            tracked.add(p);
          }
        }
      }
    }

    if (invalidatedList.length > 0) {
      const capturedGens = new Map(
        invalidatedList.map((id) => [id, this.getStageGeneration(project, id)])
      );
      const updates = invalidatedList.map((id) => {
        const st = this.registry.requireStage(id);
        return this.buildPendingStageInput(st, project.stageStates.get(id), {
          status: "stale",
          invalidationReason: invalidatedReason.get(id)!,
        });
      });

      const releaseTransition = this.beginStageTransition(project, invalidatedList);
      try {
        const saved = await this.repository.saveStageStatesBatch(
          project.canonicalRoot,
          updates
        );
        for (const rec of saved) {
          if (this.getStageGeneration(project, rec.stageId) === capturedGens.get(rec.stageId)) {
            project.stageStates.set(rec.stageId, rec);
            project.uncertainStages.delete(rec.stageId);
          }
        }
      } catch (err) {
        this.markStagesUncertain(project, invalidatedList);
        throw err;
      } finally {
        releaseTransition();
      }

      if (options.autoSchedule !== false && !project.paused && !project.closing) {
        await this.enqueueEligibleStages(
          project,
          invalidatedList,
          "Incremental change invalidation"
        );
        this.pumpScheduler();
      }

      if (project.isInitialIndexing && invalidatedList.every((id) => (project.stageStates.get(id)?.outputRevision ?? 0) === 0)) {
        // Still inside initial indexing if nothing completed before
      } else {
        project.isInitialIndexing = false;
      }

      for (const id of invalidatedList) {
        this.emitLifecycleEvent(project, "stage_stale", { stageId: id });
      }
      this.emitLifecycleEvent(project, "indexing_updated", {
        message: "Incremental change detected",
      });
    }

    return this.buildProjectStatus(project);
  }

  public async cancelStage(
    projectRoot: string,
    stageId: string,
    reason: string = "Cancelled by caller"
  ): Promise<boolean> {
    const project = this.resolveOpenProject(projectRoot);
    const stage = this.registry.requireStage(stageId);
    let cancelled = false;

    const queued = this.scheduler.remove(project.canonicalRoot, stageId);
    if (queued) {
      cancelled = true;
      const existing = project.stageStates.get(stageId);
      const capturedGen = this.bumpStageGeneration(project, stageId);
      const releaseTransition = this.beginStageTransition(project, [stageId]);
      try {
        const saved = await this.repository.saveStageState(
          project.canonicalRoot,
          this.buildPendingStageInput(stage, existing, {
            status: "cancelled",
            invalidationReason: reason,
          })
        );
        if (this.getStageGeneration(project, stageId) === capturedGen) {
          project.stageStates.set(stageId, saved);
        }
      } catch (err) {
        this.markStagesUncertain(project, [stageId]);
        throw err;
      } finally {
        releaseTransition();
      }
    }

    const running = project.runningStages.get(stageId);
    if (running) {
      cancelled = true;
      this.bumpStageGeneration(project, stageId);
      running.controller.abort(new StageCancelledError(stageId, reason));
      await running.promise;
    }

    return cancelled;
  }

  public pauseProjectIndexing(projectRoot: string): ProjectPipelineStatus {
    const project = this.resolveOpenProject(projectRoot);
    project.paused = true;
    return this.buildProjectStatus(project);
  }

  public resumeProjectIndexing(projectRoot: string): ProjectPipelineStatus {
    const project = this.resolveOpenProject(projectRoot);
    project.paused = false;
    this.pumpScheduler();
    return this.buildProjectStatus(project);
  }

  private pumpScheduler(): void {
    if (this.isShuttingDown) return;

    while (true) {
      const nextJob = this.scheduler.popNextEligible(
        (canonicalRoot) => {
          const p = this.projects.get(canonicalRoot);
          return !p || p.paused || p.closing;
        },
        (job) => this.areJobDependenciesReady(job)
      );

      if (!nextJob) break;

      const project = this.projects.get(nextJob.canonicalRoot);
      if (!project || project.closing) continue;

      const lease = this.limiter.tryAcquireStageSlot(
        nextJob.projectId,
        nextJob.stageId,
        nextJob.budget
      );
      if (!lease) {
        // Re-insert cleanly if slot raced between check and acquire
        this.scheduler.enqueue({
          projectId: nextJob.projectId,
          canonicalRoot: nextJob.canonicalRoot,
          stageId: nextJob.stageId,
          priority: nextJob.priority,
          dagDepth: nextJob.dagDepth,
          budget: nextJob.budget,
          scope: nextJob.scope,
          reason: nextJob.reason,
        });
        break;
      }

      const promise = this.executeJob(project, nextJob, lease);
      void promise.finally(() => {
        this.pumpScheduler();
      });
    }
  }

  private areJobDependenciesReady(job: QueuedStageJob): boolean {
    const project = this.projects.get(job.canonicalRoot);
    if (!project) return false;
    if (project.runningStages.has(job.stageId)) {
      return false;
    }
    const stage = this.registry.getStage(job.stageId);
    if (!stage) return false;

    for (const depId of stage.dependencies) {
      const depState = project.stageStates.get(depId);
      if (!depState || depState.status !== "completed") {
        return false;
      }
      if (
        project.runningStages.has(depId) ||
        (project.inFlightTransitions.get(depId) ?? 0) > 0 ||
        project.uncertainStages.has(depId)
      ) {
        return false;
      }
    }
    return true;
  }

  private async executeJob(
    project: ProjectPipelineState,
    job: QueuedStageJob,
    lease: StageSlotLease
  ): Promise<void> {
    const stage = this.registry.requireStage(job.stageId);
    const controller = new AbortController();
    const startGeneration = this.getStageGeneration(project, stage.id);
    const startRevision = project.currentRevision;
    const startedAtMs = Date.now();
    let lastProgressAt = 0;

    const executionEntry: RunningStageExecution = {
      stageId: stage.id,
      generation: startGeneration,
      inputRevision: startRevision,
      inputFingerprint: "",
      controller,
      lease,
      startedAtMs,
      promise: Promise.resolve(),
    };
    project.runningStages.set(stage.id, executionEntry);

    const runPromise = (async () => {
      try {
        // Double check prerequisites immediately before starting
        for (const depId of stage.dependencies) {
          const depRec = project.stageStates.get(depId);
          if (!depRec || depRec.status !== "completed") {
            return;
          }
        }

        const expectedFingerprint = await this.computeStageFingerprint(project, stage);
        const existing = project.stageStates.get(stage.id);

        // Reuse check: unchanged version & fingerprint while already completed and not uncertain
        if (
          existing?.status === "completed" &&
          existing.stageVersion === stage.version &&
          existing.inputFingerprint === expectedFingerprint &&
          !project.uncertainStages.has(stage.id)
        ) {
          project.pendingScopes.delete(stage.id);
          return;
        }

        if (project.closing || this.isShuttingDown || controller.signal.aborted) {
          const cancelledRec = await this.repository.saveStageState(
            project.canonicalRoot,
            this.buildPendingStageInput(stage, existing, {
              status: "cancelled",
              invalidationReason: "Cancelled before stage start",
            })
          );
          project.stageStates.set(stage.id, cancelledRec);
          return;
        }

        const runningRec = await this.repository.saveStageState(
          project.canonicalRoot,
          this.buildPendingStageInput(stage, existing, {
            inputRevision: startRevision,
            inputFingerprint: expectedFingerprint,
            status: "running",
            startedAtMs,
            completedAtMs: null,
            errorInfo: null,
            invalidationReason: job.reason ?? existing?.invalidationReason ?? null,
          })
        );
        project.stageStates.set(stage.id, runningRec);

        const stageStorage = this.repository.createStageStorageFacade(project.canonicalRoot);
        const scopeSnapshot: InvalidationScope = {
          fullReset: job.scope.fullReset,
          affectedPaths: [...job.scope.affectedPaths],
          reasons: [...job.scope.reasons],
          renames: [...(job.scope.renames ?? [])],
        };

        // Watchers report a directory as one affected path, while downstream stages operate on
        // file rows. Expand persisted subtrees through bounded Rust cursors. If the scope grows
        // beyond the bounded orchestration envelope, use each stage's exhaustive full cursor.
        if (!scopeSnapshot.fullReset && scopeSnapshot.affectedPaths.length > 0) {
          const lookup = await stageStorage.getFilesByPaths(scopeSnapshot.affectedPaths);
          const directories = lookup.records.filter((record) => record.entryType === "folder");
          const expanded = new Set(scopeSnapshot.affectedPaths);
          const maxExpandedPaths = 5_000;
          for (const directory of directories) {
            let afterFileId = 0;
            for (;;) {
              const page = await stageStorage.listFilesByPrefixCursor({
                prefix: directory.relativePath,
                afterFileId,
                limit: 500,
              });
              for (const record of page) {
                expanded.add(record.relativePath);
                if (expanded.size > maxExpandedPaths) {
                  scopeSnapshot.fullReset = true;
                  scopeSnapshot.reasons.push("directory_subtree_scope_exceeded_bounded_limit");
                  break;
                }
              }
              if (scopeSnapshot.fullReset || page.length < 500) break;
              afterFileId = page[page.length - 1]!.fileId;
            }
            if (scopeSnapshot.fullReset) break;
          }
          scopeSnapshot.affectedPaths = scopeSnapshot.fullReset ? [] : Array.from(expanded);
        }

        const stageRuntime = this.getOrCreateStageMeta(project, stage.id);
        stageRuntime.isIncremental =
          (existing?.outputRevision ?? 0) > 0 &&
          !scopeSnapshot.fullReset &&
          scopeSnapshot.affectedPaths.length > 0;
        stageRuntime.reusedOnRestart = false;
        stageRuntime.liveProgress = normalizeProgressCounters({
          processedItems: 0,
          totalItems: null,
          phase: "starting",
        });

        this.emitLifecycleEvent(project, "stage_started", { stageId: stage.id });

        const context: IndexStageContext = {
          projectId: project.projectId,
          runtimeProjectId: project.runtimeProjectId ?? undefined,
          canonicalRoot: project.canonicalRoot,
          inputRevision: startRevision,
          inputFingerprint: expectedFingerprint,
          previousOutputRevision: existing?.outputRevision ?? 0,
          previousCheckpointMeta: existing?.checkpointMeta ?? null,
          invalidationScope: scopeSnapshot,
          upstreamOutputs: this.buildUpstreamOutputs(project, stage),
          signal: controller.signal,
          resourceBudget: {
            workloadKind: lease.workloadKind,
            estimatedMemoryBytes: lease.memoryBytes,
            maxBatchSize: job.budget.maxBatchSize,
            maxConcurrentStorageOps: job.budget.maxConcurrentStorageOps,
          },
          reportProgress: (progress) => {
            const normalized = normalizeProgressCounters(progress, null, progress.checkpointMeta);
            stageRuntime.liveProgress = normalized;

            const now = Date.now();
            const isTerminalBatch =
              normalized.totalItems !== null &&
              normalized.totalItems > 0 &&
              normalized.processedItems >= normalized.totalItems;
            if (!isTerminalBatch && now - lastProgressAt < PROGRESS_THROTTLE_MS) {
              return;
            }
            lastProgressAt = now;
            if (progress.checkpointMeta !== undefined) {
              const cur = project.stageStates.get(stage.id);
              if (cur && cur.status === "running") {
                cur.checkpointMeta = progress.checkpointMeta.slice(0, 8000);
              }
            }
            this.emitLifecycleEvent(project, "stage_progress", { stageId: stage.id });
          },
          storage: stageStorage,
        };

        const result = await stage.execute(context);
        const completedAtMs = Date.now();
        project.totalExecutionMs += Math.max(0, completedAtMs - startedAtMs);

        // Verify stage was not cancelled or superseded by a newer revision while running
        const superseded =
          controller.signal.aborted ||
          this.getStageGeneration(project, stage.id) !== startGeneration ||
          project.currentRevision !== startRevision;

        if (superseded) {
          const curState = project.stageStates.get(stage.id);
          const nextStatus: StageStatus =
            controller.signal.reason instanceof StageCancelledError &&
            controller.signal.reason.message.includes("Cancelled by")
              ? "cancelled"
              : "stale";
          const staleRec = await this.repository.saveStageState(
            project.canonicalRoot,
            this.buildPendingStageInput(stage, curState, {
              status: nextStatus,
              completedAtMs: null,
              invalidationReason:
                nextStatus === "cancelled"
                  ? "Cancelled during execution"
                  : "Input revision invalidated while executing",
            })
          );
          project.stageStates.set(stage.id, staleRec);
          return;
        }

        // Atomic durable completion commit
        const metricsBasedProgress = normalizeProgressCounters(
          null,
          result.metrics ?? null,
          result.checkpointMeta ?? null
        );
        const priorLive = stageRuntime.liveProgress;
        const resolvedProcessed =
          metricsBasedProgress.processedItems > 0
            ? metricsBasedProgress.processedItems
            : priorLive?.processedItems ?? 0;
        const rawCompletedTotal =
          metricsBasedProgress.totalItems ??
          (priorLive?.totalItems !== null &&
          priorLive?.totalItems !== undefined &&
          priorLive.totalItems >= resolvedProcessed
            ? priorLive.totalItems
            : resolvedProcessed > 0
              ? resolvedProcessed
              : null);
        const resolvedTotal =
          rawCompletedTotal !== null && rawCompletedTotal < resolvedProcessed
            ? resolvedProcessed
            : rawCompletedTotal;
        const finalProgress = {
          ...metricsBasedProgress,
          processedItems: resolvedProcessed,
          totalItems: resolvedTotal,
          warningsCount: Math.max(
            metricsBasedProgress.warningsCount,
            priorLive?.warningsCount ?? 0
          ),
          failedItems: Math.max(
            metricsBasedProgress.failedItems,
            priorLive?.failedItems ?? 0
          ),
          phase: metricsBasedProgress.phase ?? priorLive?.phase ?? "completed",
        };
        if (finalProgress.totalItems !== null && finalProgress.totalItems > 0) {
          finalProgress.progressPercent = 100;
        }
        // Merge metrics + checkpoint fields cleanly so recovery on restart keeps accurate counters
        let mergedCheckpointMeta = result.checkpointMeta ?? null;
        if (result.metrics) {
          let existingObj: Record<string, unknown> = {};
          if (mergedCheckpointMeta) {
            try {
              const p = JSON.parse(mergedCheckpointMeta) as unknown;
              if (p && typeof p === "object" && !Array.isArray(p)) {
                existingObj = p as Record<string, unknown>;
              }
            } catch {
              // ignore non-json
            }
          }
          mergedCheckpointMeta = JSON.stringify({
            ...existingObj,
            processedItems: finalProgress.processedItems,
            totalItems: finalProgress.totalItems,
            createdItems: finalProgress.createdItems,
            updatedItems: finalProgress.updatedItems,
            deletedItems: finalProgress.deletedItems,
            reusedItems: finalProgress.reusedItems,
            skippedItems: finalProgress.skippedItems,
            failedItems: finalProgress.failedItems,
            warningsCount: finalProgress.warningsCount,
          }).slice(0, 8000);
        }
        stageRuntime.liveProgress = finalProgress;
        stageRuntime.recoveredFromCrash = false;

        const completedRec = await this.repository.saveStageState(
          project.canonicalRoot,
          this.buildPendingStageInput(stage, project.stageStates.get(stage.id), {
            inputRevision: startRevision,
            inputFingerprint: expectedFingerprint,
            outputRevision: result.outputRevision,
            status: "completed",
            startedAtMs,
            completedAtMs,
            errorInfo: null,
            retryCount: 0,
            invalidationReason: null,
            checkpointMeta: mergedCheckpointMeta,
          })
        );

        // Re-check supersession AFTER persistence so a concurrent invalidation during
        // saveStageState cannot be overwritten by a stale completion commit.
        const supersededAfterCommit =
          controller.signal.aborted ||
          this.getStageGeneration(project, stage.id) !== startGeneration ||
          project.currentRevision !== startRevision;
        if (supersededAfterCommit) {
          try {
            const staleRec = await this.repository.saveStageState(
              project.canonicalRoot,
              this.buildPendingStageInput(stage, project.stageStates.get(stage.id), {
                status: "stale",
                completedAtMs: null,
                invalidationReason: "Invalidated while completion commit was persisting",
              })
            );
            if (this.getStageGeneration(project, stage.id) === startGeneration) {
              project.stageStates.set(stage.id, staleRec);
            }
          } catch {
            this.markStagesUncertain(project, [stage.id]);
          }
          return;
        }

        project.stageStates.set(stage.id, completedRec);
        project.uncertainStages.delete(stage.id);
        project.pendingScopes.delete(stage.id);
        project.lastCompletedStage = stage.id;
        // Release runningStages barrier right after durable persistence + in-memory sync
        // so stage_completed listeners and queries observe the published ready state cleanly.
        if (project.runningStages.get(stage.id) === executionEntry) {
          project.runningStages.delete(stage.id);
        }
        this.emitLifecycleEvent(project, "stage_completed", { stageId: stage.id });

        const allStages = this.registry.getRegisteredStages();
        const allReady =
          allStages.length > 0 &&
          allStages.every((s) => project.stageStates.get(s.id)?.status === "completed");
        if (allReady) {
          project.readyAtMs = completedAtMs;
          project.isInitialIndexing = false;
          this.emitLifecycleEvent(project, "indexing_ready", {
            message: "Project indexed successfully",
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const curState = project.stageStates.get(stage.id);

        try {
          if (err instanceof IncompleteInputError) {
            const staleRec = await this.repository.saveStageState(
              project.canonicalRoot,
              this.buildPendingStageInput(stage, curState, {
                status: "stale",
                completedAtMs: null,
                errorInfo: message,
                invalidationReason: message,
              })
            );
            if (this.getStageGeneration(project, stage.id) === startGeneration) {
              project.stageStates.set(stage.id, staleRec);
            }
            project.lastError = message;
            await this.markDescendantsBlocked(project, stage.id, message);
            this.emitLifecycleEvent(project, "stage_stale", { stageId: stage.id });
            this.emitLifecycleEvent(project, "indexing_updated", {
              stageId: stage.id,
              message,
            });
            return;
          }

          if (controller.signal.aborted || err instanceof StageCancelledError) {
            const isInvalidatedAbort =
              controller.signal.reason instanceof StageCancelledError &&
              (controller.signal.reason.message.includes("Invalidated") ||
                controller.signal.reason.message.includes("Superseded"));
            const saved = await this.repository.saveStageState(
              project.canonicalRoot,
              this.buildPendingStageInput(stage, curState, {
                status: isInvalidatedAbort ? "stale" : "cancelled",
                invalidationReason: message,
                completedAtMs: null,
              })
            );
            if (this.getStageGeneration(project, stage.id) === startGeneration) {
              project.stageStates.set(stage.id, saved);
            }
            this.emitLifecycleEvent(project, isInvalidatedAbort ? "stage_stale" : "stage_failed", {
              stageId: stage.id,
            });
            return;
          }

          project.lastError = message;
          const failedRec = await this.repository.saveStageState(
            project.canonicalRoot,
            this.buildPendingStageInput(stage, curState, {
              status: "failed",
              completedAtMs: Date.now(),
              errorInfo: message,
              retryCount: (curState?.retryCount ?? 0) + 1,
            })
          );
          if (this.getStageGeneration(project, stage.id) === startGeneration) {
            project.stageStates.set(stage.id, failedRec);
          }

          // Cascade blocked state to downstream dependents & unqueue any queued downstream jobs
          await this.markDescendantsBlocked(project, stage.id, message);
          this.emitLifecycleEvent(project, "stage_failed", { stageId: stage.id });
          this.emitLifecycleEvent(project, "indexing_failed", {
            stageId: stage.id,
            message,
          });
        } catch {
          // Fail closed: if persistence itself failed while recording error/cancellation,
          // mark this stage and its descendants uncertain so queries never trust stale state.
          this.markStagesUncertain(project, [
            stage.id,
            ...this.registry.getGraph().getDescendants(stage.id),
          ]);
        }
      } finally {
        if (project.runningStages.get(stage.id) === executionEntry) {
          project.runningStages.delete(stage.id);
        }
        this.limiter.releaseStageSlot(lease);
      }
    })();

    executionEntry.promise = runPromise;
    return runPromise;
  }

  private async markDescendantsBlocked(
    project: ProjectPipelineState,
    failedStageId: string,
    errMessage: string
  ): Promise<void> {
    const graph = this.registry.getGraph();
    const updates = [];
    for (const descId of graph.getDescendants(failedStageId)) {
      this.scheduler.remove(project.canonicalRoot, descId);
      const descStage = this.registry.requireStage(descId);
      const cur = project.stageStates.get(descId);
      updates.push(
        this.buildPendingStageInput(descStage, cur, {
          status: "blocked",
          invalidationReason: `Blocked by failed upstream stage '${failedStageId}': ${errMessage}`,
        })
      );
    }
    if (updates.length > 0) {
      const descIds = updates.map((u) => u.stageId);
      const capturedGens = new Map(
        descIds.map((id) => [id, this.getStageGeneration(project, id)])
      );
      const releaseTransition = this.beginStageTransition(project, descIds);
      try {
        const saved = await this.repository.saveStageStatesBatch(
          project.canonicalRoot,
          updates
        );
        for (const r of saved) {
          if (this.getStageGeneration(project, r.stageId) === capturedGens.get(r.stageId)) {
            project.stageStates.set(r.stageId, r);
          }
        }
      } catch (err) {
        this.markStagesUncertain(project, descIds);
        throw err;
      } finally {
        releaseTransition();
      }
    }
  }

  public getProjectPipelineStatus(projectRoot: string): ProjectPipelineStatus {
    const project = this.resolveOpenProject(projectRoot);
    return this.buildProjectStatus(project);
  }

  public getStageStatus(
    projectRoot: string,
    stageId: string
  ): ProjectStageDiagnostic | null {
    const project = this.resolveOpenProject(projectRoot);
    this.registry.requireStage(stageId);
    return this.buildProjectStatus(project).stages[stageId] ?? null;
  }

  private buildProjectStatus(project: ProjectPipelineState): ProjectPipelineStatus {
    const statusCounts: Record<StageStatus, number> = {
      pending: 0,
      queued: 0,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      stale: 0,
      blocked: 0,
    };
    const stages: Record<string, ProjectStageDiagnostic> = {};

    for (const stage of this.registry.getRegisteredStages()) {
      const rec = project.stageStates.get(stage.id);
      const status = (rec?.status ?? "pending") as StageStatus;
      const transitioning =
        (project.inFlightTransitions.get(stage.id) ?? 0) > 0 ||
        project.runningStages.has(stage.id);
      const publicationUncertain = project.uncertainStages.has(stage.id);
      statusCounts[status] = (statusCounts[status] ?? 0) + 1;
      stages[stage.id] = {
        stageId: stage.id,
        version: rec?.stageVersion ?? stage.version,
        status,
        inputRevision: rec?.inputRevision ?? 0,
        inputFingerprint: rec?.inputFingerprint ?? "",
        outputRevision: rec?.outputRevision ?? 0,
        retryCount: rec?.retryCount ?? 0,
        startedAtMs: rec?.startedAtMs ?? null,
        completedAtMs: rec?.completedAtMs ?? null,
        updatedAtMs: rec?.updatedAtMs ?? 0,
        lastError: rec?.errorInfo ?? null,
        invalidationReason: rec?.invalidationReason ?? null,
        checkpointMeta: rec?.checkpointMeta ?? null,
        dependencies: [...stage.dependencies],
        transitioning,
        publicationUncertain,
      };
    }

    const queuedJobs = this.scheduler.getProjectJobs(project.canonicalRoot).length;

    return {
      projectId: project.projectId,
      canonicalRoot: project.canonicalRoot,
      runtimeProjectId: project.runtimeProjectId,
      currentRevision: project.currentRevision,
      paused: project.paused,
      closing: project.closing,
      publicationBlocked:
        project.inFlightTransitions.size > 0 || project.uncertainStages.size > 0,
      lastCompletedStage: project.lastCompletedStage,
      pendingJobs: queuedJobs + statusCounts.pending,
      activeJobs: project.runningStages.size,
      failedJobs: statusCounts.failed,
      staleStages: statusCounts.stale,
      totalExecutionMs: project.totalExecutionMs,
      lastError: project.lastError,
      statusCounts,
      stages,
    };
  }

  public getGlobalDiagnostics(): GlobalPipelineDiagnostics {
    const limiterStats = this.limiter.getStats();
    const schedStats = this.scheduler.getDiagnostics();
    let pausedProjects = 0;
    for (const p of this.projects.values()) {
      if (p.paused) pausedProjects++;
    }

    return {
      activeProjects: this.projects.size,
      pausedProjects,
      activeStageCount: limiterStats.activeGlobal,
      activeCpuStageCount: limiterStats.activeCpu,
      activeIoStageCount: limiterStats.activeIo,
      queuedStageCount: schedStats.queuedCount,
      allocatedMemoryBytes: limiterStats.allocatedMemoryBytes,
      availableGlobalSlots: limiterStats.availableGlobalSlots,
      availableMemoryBytes: limiterStats.availableMemoryBytes,
      storageOperationsInProgress: limiterStats.activeStorageOps,
      rejectedJobs: schedStats.rejectedJobs,
      deduplicatedJobs: schedStats.deduplicatedJobs,
    };
  }

  /**
   * Waits until a project's queued + active stages finish or settle (helpful in tests & shutdown).
   */
  public async waitForProjectIdle(
    projectRoot: string,
    timeoutMs: number = 10_000
  ): Promise<ProjectPipelineStatus> {
    const project = this.resolveOpenProject(projectRoot);
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const running = Array.from(project.runningStages.values());
      const queued = this.scheduler
        .getProjectJobs(project.canonicalRoot)
        .filter((j) => this.areJobDependenciesReady(j));

      if (running.length === 0 && (project.paused || queued.length === 0)) {
        return this.buildProjectStatus(project);
      }

      if (running.length > 0) {
        await Promise.race([
          Promise.all(running.map((r) => r.promise)),
          new Promise((r) => setTimeout(r, 25)),
        ]);
      } else {
        this.pumpScheduler();
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    throw new Error(
      `Timed out waiting for project '${project.canonicalRoot}' pipeline to settle`
    );
  }

  public async closeProject(
    projectRoot: string,
    options: ShutdownPipelineOptions = {}
  ): Promise<void> {
    const project = this.resolveOpenProject(projectRoot);
    await this.withProjectLock(project.canonicalRoot, async () => {
      project.closing = true;
      const queuedRemoved = this.scheduler.removeProjectJobs(project.canonicalRoot);

      if (queuedRemoved.length > 0) {
        const updates = queuedRemoved.map((q) => {
          const st = this.registry.requireStage(q.stageId);
          return this.buildPendingStageInput(st, project.stageStates.get(q.stageId), {
            status: "cancelled",
            invalidationReason: "Project pipeline closed before execution",
          });
        });
        const saved = await this.repository.saveStageStatesBatch(
          project.canonicalRoot,
          updates
        );
        for (const r of saved) {
          project.stageStates.set(r.stageId, r);
        }
      }

      const mode = options.mode ?? "cancel";
      const running = Array.from(project.runningStages.values());
      if (running.length > 0) {
        if (mode === "cancel") {
          for (const run of running) {
            run.controller.abort(
              new StageCancelledError(run.stageId, "Project pipeline closed")
            );
          }
        }
        const timeoutMs = options.timeoutMs ?? 5_000;
        await Promise.race([
          Promise.allSettled(running.map((r) => r.promise)),
          new Promise((r) => setTimeout(r, timeoutMs)),
        ]);
      }

      await this.repository.closeProject(project.canonicalRoot);
      this.emitLifecycleEvent(project, "indexing_stopped", {
        message: "Project indexing stopped",
      });
      this.projects.delete(project.canonicalRoot);
      for (const [alias, target] of this.pathAliases) {
        if (target === project.canonicalRoot) {
          this.pathAliases.delete(alias);
        }
      }
    });
  }

  public async shutdownPipeline(
    options: ShutdownPipelineOptions = {}
  ): Promise<void> {
    this.isShuttingDown = true;
    const roots = Array.from(this.projects.keys());
    for (const root of roots) {
      if (this.projects.has(root)) {
        await this.closeProject(root, options);
      }
    }
    this.scheduler.clear();
    this.isShuttingDown = false;
  }
}
