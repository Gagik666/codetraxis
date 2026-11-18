import type { OpenProjectDescriptor, ProjectLifecycleController } from "./projectLifecycle";
import {
  CANONICAL_STAGE_ORDER,
  STAGE_DISPLAY_NAMES,
} from "./indexingStatusHelpers";
import type {
  IndexingLifecycleEvent,
  ProjectIndexingSnapshot,
  ProjectStageStatusSnapshot,
} from "./stageTypes";

export class IndexingStatusError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = "IndexingStatusError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

const VALID_PROJECT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function validateRegisteredProjectIdParam(rawId: string): string {
  const trimmed = typeof rawId === "string" ? rawId.trim() : "";
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    !VALID_PROJECT_ID_RE.test(trimmed)
  ) {
    throw new IndexingStatusError(
      "INVALID_PROJECT_ID",
      "Invalid project identifier.",
      400
    );
  }
  return trimmed;
}

export class ProjectIndexingStatusService {
  constructor(private readonly lifecycle: ProjectLifecycleController) {}

  public listActiveProjects(): Array<{
    projectId: string;
    storageProjectId: string | null;
    runtimeProjectId: string | null;
    projectName: string;
  }> {
    return this.lifecycle
      .listOpenProjects()
      .map((desc) => {
        const primaryId = desc.runtimeProjectId ?? desc.projectId;
        if (!primaryId) return null;
        return {
          projectId: primaryId,
          storageProjectId: desc.projectId,
          runtimeProjectId: desc.runtimeProjectId,
          projectName: desc.projectName,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }

  private resolveRegisteredOpenDescriptor(projectId: string): OpenProjectDescriptor {
    const cleanId = validateRegisteredProjectIdParam(projectId);
    const open = this.lifecycle.listOpenProjects();
    const matched = open.find(
      (p) => p.runtimeProjectId === cleanId || p.projectId === cleanId
    );
    if (!matched) {
      throw new IndexingStatusError(
        "PROJECT_NOT_REGISTERED",
        `Project '${cleanId}' is not currently registered or open.`,
        404
      );
    }
    return matched;
  }

  private buildInitializingSnapshot(
    descriptor: OpenProjectDescriptor,
    requestedId: string
  ): ProjectIndexingSnapshot {
    const now = Date.now();
    const stages: ProjectStageStatusSnapshot[] = CANONICAL_STAGE_ORDER.map((stageId, order) => ({
      stageId,
      displayName: STAGE_DISPLAY_NAMES[stageId] ?? stageId,
      order,
      version: 1,
      status: "pending",
      isIncremental: false,
      reusedOnRestart: false,
      recoveredFromCrash: false,
      startedAtMs: null,
      updatedAtMs: now,
      completedAtMs: null,
      inputRevision: 0,
      outputRevision: 0,
      retryCount: 0,
      progress: {
        processedItems: 0,
        totalItems: null,
        createdItems: 0,
        updatedItems: 0,
        deletedItems: 0,
        reusedItems: 0,
        skippedItems: 0,
        failedItems: 0,
        warningsCount: 0,
        progressPercent: null,
        phase: "initializing",
        message: "Preparing project index lifecycle",
      },
      errorSummary: null,
      invalidationReason: null,
    }));

    return {
      projectId: descriptor.runtimeProjectId ?? descriptor.projectId ?? requestedId,
      storageProjectId: descriptor.projectId ?? requestedId,
      projectName: descriptor.projectName,
      overallStatus: "initializing",
      isInitialIndexing: true,
      reusedExistingIndex: false,
      recoveredFromInterruption: false,
      completedStages: 0,
      totalStages: stages.length,
      currentStageId: null,
      startedAt: now,
      updatedAt: now,
      readyAt: null,
      revision: 0,
      eventSequence: 0,
      stages,
      warnings: [],
      errors: [],
    };
  }

  public getSnapshot(projectId: string): ProjectIndexingSnapshot {
    const descriptor = this.resolveRegisteredOpenDescriptor(projectId);
    const snap =
      this.lifecycle.pipelineManager.getProjectIndexingSnapshot(descriptor.canonicalRoot) ??
      this.lifecycle.pipelineManager.getProjectIndexingSnapshot(projectId);

    if (!snap) {
      return this.buildInitializingSnapshot(descriptor, projectId);
    }

    return {
      ...snap,
      projectName: descriptor.projectName,
    };
  }

  public subscribeProjectEvents(
    projectId: string,
    listener: (event: IndexingLifecycleEvent) => void
  ): () => void {
    const descriptor = this.resolveRegisteredOpenDescriptor(projectId);
    const canonicalRoot = descriptor.canonicalRoot;
    const knownIds = new Set(
      [descriptor.projectId, descriptor.runtimeProjectId, projectId].filter(
        (v): v is string => Boolean(v)
      )
    );

    const unsubPipeline = this.lifecycle.pipelineManager.onLifecycleEvent((event) => {
      if (knownIds.has(event.projectId) || knownIds.has(event.storageProjectId)) {
        listener(event);
      }
    });

    const unsubClose = this.lifecycle.onProjectClosed((closedCanonical) => {
      if (closedCanonical !== canonicalRoot) return;
      const fallback = this.buildInitializingSnapshot(descriptor, projectId);
      listener({
        type: "indexing_stopped",
        projectId: fallback.projectId,
        storageProjectId: fallback.storageProjectId,
        revision: fallback.revision,
        eventSequence: Number.MAX_SAFE_INTEGER,
        timestamp: Date.now(),
        overallStatus: "stopped",
        isInitialIndexing: fallback.isInitialIndexing,
        completedStages: fallback.completedStages,
        totalStages: fallback.totalStages,
        currentStageId: null,
        message: "Project closed",
      });
    });

    return () => {
      unsubPipeline();
      unsubClose();
    };
  }

  public async retryStage(projectId: string, stageId: string): Promise<ProjectIndexingSnapshot> {
    const descriptor = this.resolveRegisteredOpenDescriptor(projectId);
    if (!this.lifecycle.pipelineManager.registry.getStage(stageId)) {
      throw new IndexingStatusError(
        "UNKNOWN_STAGE",
        `Unknown indexing stage '${stageId}'.`,
        400
      );
    }

    const currentSnap = this.getSnapshot(projectId);
    const stageDiag = currentSnap.stages.find((s) => s.stageId === stageId);
    if (!stageDiag || (stageDiag.status !== "failed" && stageDiag.status !== "cancelled")) {
      throw new IndexingStatusError(
        "STAGE_NOT_RETRYABLE",
        `Stage '${stageId}' cannot be retried from state '${stageDiag?.status ?? "unknown"}'. Only failed or cancelled stages can be retried.`,
        409
      );
    }

    await this.lifecycle.pipelineManager.startStage(descriptor.canonicalRoot, stageId, {
      includeDependencies: true,
      reason: "User retry from indexing status panel",
    });

    return this.getSnapshot(projectId);
  }
}
