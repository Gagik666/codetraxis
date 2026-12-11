import path from "node:path";
import type { StageStateRecord, StageStatus } from "../../native/codetraxisCore";
import type {
  IndexingErrorItem,
  IndexingLifecycleEvent,
  IndexingStageProgressCounters,
  IndexingWarningItem,
  ProjectIndexingOverallStatus,
  ProjectIndexingSnapshot,
  ProjectPipelineStatus,
  ProjectStageDiagnostic,
  ProjectStageStatusSnapshot,
  StageProgressReport,
} from "./stageTypes";

export const CANONICAL_STAGE_ORDER = [
  "project-discovery",
  "file-classification",
  "source-parsing",
  "symbol-index",
  "literal-index",
  "dependency-index",
  "project-graph",
  "knowledge-index",
] as const;

export const STAGE_DISPLAY_NAMES: Record<string, string> = {
  "project-discovery": "Project Discovery",
  "file-classification": "File Classification",
  "source-parsing": "Source Parsing / AST",
  "symbol-index": "Symbol Index",
  "literal-index": "Literal Index",
  "dependency-index": "Dependency Index",
  "project-graph": "Project Graph",
  "knowledge-index": "Knowledge Index",
};

export interface StageRuntimeMeta {
  isIncremental: boolean;
  reusedOnRestart: boolean;
  recoveredFromCrash: boolean;
  liveProgress: IndexingStageProgressCounters | null;
}

export interface ProjectLifecycleSnapshotInput {
  projectId: string;
  storageProjectId: string;
  canonicalRoot: string;
  projectName?: string;
  pipelineStatus: ProjectPipelineStatus;
  eventSequence: number;
  isInitialIndexing: boolean;
  reusedExistingIndex: boolean;
  recoveredFromInterruption: boolean;
  startedAtMs: number | null;
  readyAtMs: number | null;
  stageMetaByStageId?: ReadonlyMap<string, StageRuntimeMeta>;
}

/**
 * Sanitizes stage errors/messages so raw stack traces, secret tokens, and arbitrary host home paths
 * are never surfaced to normal UI views.
 */
export function sanitizeIndexingMessage(raw: string | null | undefined, canonicalRoot?: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return null;

  let cleaned = firstLine
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk_live|sk_test|pk_live|pk_test|ghp|xoxb)_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");

  if (canonicalRoot) {
    cleaned = cleaned.split(canonicalRoot).join("<project>");
  }

  // Strip home directory prefix if inadvertently present in native/FS errors
  cleaned = cleaned.replace(/\/(?:Users|home)\/[^/\s]+/g, "~");

  return cleaned.length > 260 ? `${cleaned.slice(0, 257)}...` : cleaned;
}

export function normalizeProgressCounters(
  report?: StageProgressReport | null,
  metrics?: Record<string, number> | null,
  checkpointMetaRaw?: string | null
): IndexingStageProgressCounters {
  let metaObj: Record<string, unknown> = {};
  if (checkpointMetaRaw) {
    try {
      const parsed = JSON.parse(checkpointMetaRaw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        metaObj = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-json checkpointMeta
    }
  }

  const num = (...candidates: Array<unknown>): number | undefined => {
    for (const c of candidates) {
      if (typeof c === "number" && Number.isFinite(c) && c >= 0) {
        return Math.trunc(c);
      }
    }
    return undefined;
  };

  const metricsActivitySum =
    metrics &&
    (metrics.inserted !== undefined ||
      metrics.updated !== undefined ||
      metrics.unchanged !== undefined ||
      metrics.deleted !== undefined)
      ? (num(metrics.inserted) ?? 0) +
        (num(metrics.updated) ?? 0) +
        (num(metrics.unchanged) ?? 0) +
        (num(metrics.deleted) ?? 0)
      : undefined;

  const processedItems =
    num(
      report?.processedItems,
      report?.processed,
      metrics?.processedItems,
      metrics?.processed,
      metrics?.candidatesScanned,
      metrics?.examined,
      metrics?.processedFiles,
      metrics?.totalProcessed,
      metrics?.trackedFiles,
      metrics?.totalFiles !== undefined
        ? (num(metrics.totalFiles) ?? 0) + (num(metrics.totalFolders) ?? 0)
        : undefined,
      metricsActivitySum,
      metaObj.processedItems,
      metaObj.processed,
      metaObj.candidatesScanned,
      metaObj.examined
    ) ?? 0;

  const rawTotal =
    report?.totalItems !== undefined
      ? report.totalItems
      : report?.total !== undefined
        ? report.total
        : num(
            metrics?.totalItems,
            metrics?.total,
            metrics?.eligibleTotal,
            metaObj.totalItems,
            metaObj.total
          );

  const totalItems =
    typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
      ? Math.trunc(rawTotal)
      : null;

  const createdItems =
    num(
      report?.createdItems,
      metrics?.inserted,
      metrics?.parsedCompleted,
      metrics?.filesExtracted,
      metrics?.filesResolved,
      metrics?.upserted,
      metaObj.createdItems,
      metaObj.inserted
    ) ?? 0;

  const updatedItems =
    num(report?.updatedItems, metrics?.updated, metaObj.updatedItems, metaObj.updated) ?? 0;

  const deletedItems =
    num(
      report?.deletedItems,
      metrics?.deleted,
      metrics?.deletedStale,
      metrics?.excludedDeleted,
      metrics?.filesCleared,
      metaObj.deletedItems,
      metaObj.deleted
    ) ?? 0;

  const reusedItems =
    num(
      report?.reusedItems,
      metrics?.reused,
      metrics?.reusedCached,
      metrics?.filesReused,
      metrics?.unchanged,
      metaObj.reusedItems,
      metaObj.reused,
      metaObj.reusedCached,
      metaObj.filesReused
    ) ?? 0;

  const skippedItems =
    num(
      report?.skippedItems,
      metrics?.skippedOversized,
      metrics?.unsupported,
      metrics?.filesSkippedNonCompleted,
      metaObj.skippedItems
    ) ?? 0;

  const failedItems =
    num(
      report?.failedItems,
      (num(metrics?.syntaxErrors) ?? 0) + (num(metrics?.unreadable) ?? 0) + (num(metrics?.astDecodeFailed) ?? 0) ||
        undefined,
      metaObj.failedItems
    ) ?? 0;

  const warningsCount =
    num(
      report?.warningsCount,
      metrics?.warningsCount,
      (num(metrics?.syntaxErrors) ?? 0) +
        (num(metrics?.skippedOversized) ?? 0) +
        (num(metrics?.unreadable) ?? 0) +
        (num(metrics?.unresolvedCount) ?? 0) +
        (num(metrics?.ambiguousCount) ?? 0) +
        (num(metrics?.unsupported) ?? 0) +
        (num(metrics?.astDecodeFailed) ?? 0) || undefined,
      metaObj.warningsCount
    ) ?? 0;

  let progressPercent: number | null = null;
  if (totalItems !== null && totalItems > 0) {
    progressPercent = Math.min(100, Math.max(0, Math.round((processedItems / totalItems) * 100)));
  }

  return {
    processedItems,
    totalItems,
    createdItems,
    updatedItems,
    deletedItems,
    reusedItems,
    skippedItems,
    failedItems,
    warningsCount,
    progressPercent,
    phase: report?.phase ?? (typeof metaObj.phase === "string" ? metaObj.phase : null),
    message: report?.message ?? (typeof metaObj.message === "string" ? metaObj.message : null),
  };
}

export function deriveOverallProjectStatus(params: {
  closing: boolean;
  stages: ReadonlyArray<{ status: StageStatus }>;
  isInitialIndexing: boolean;
}): ProjectIndexingOverallStatus {
  if (params.closing) {
    return "stopped";
  }

  if (params.stages.length === 0) {
    return "initializing";
  }

  const hasFailed = params.stages.some((s) => s.status === "failed");
  const hasRunning = params.stages.some((s) => s.status === "running");
  const hasQueued = params.stages.some((s) => s.status === "queued");
  const hasPending = params.stages.some((s) => s.status === "pending");
  const hasStale = params.stages.some((s) => s.status === "stale");
  const hasBlocked = params.stages.some((s) => s.status === "blocked");
  const hasCancelled = params.stages.some((s) => s.status === "cancelled");
  const allCompleted = params.stages.every((s) => s.status === "completed");

  if (hasFailed) {
    return "failed";
  }

  if (hasRunning || hasQueued) {
    return params.isInitialIndexing ? "indexing" : "updating";
  }

  if (allCompleted) {
    return "ready";
  }

  if (params.isInitialIndexing && hasPending && !hasStale && !hasCancelled && !hasBlocked) {
    return "indexing";
  }

  if (hasStale) {
    return "stale";
  }

  if (hasBlocked || hasCancelled || hasPending) {
    return "partially_ready";
  }

  return "partially_ready";
}

export function buildStageStatusSnapshot(params: {
  stageId: string;
  order: number;
  diag: ProjectStageDiagnostic;
  runtimeMeta?: StageRuntimeMeta;
  canonicalRoot: string;
}): ProjectStageStatusSnapshot {
  const { stageId, order, diag, runtimeMeta, canonicalRoot } = params;
  const baseProgress =
    runtimeMeta?.liveProgress ?? normalizeProgressCounters(null, null, diag.checkpointMeta);

  // If completed with unknown total previously, keep real processed/100 only when known OR reflect completion cleanly
  const progress: IndexingStageProgressCounters =
    diag.status === "completed" && baseProgress.totalItems !== null && baseProgress.totalItems > 0
      ? { ...baseProgress, progressPercent: 100 }
      : diag.status === "completed" && baseProgress.totalItems === null && baseProgress.processedItems > 0
        ? { ...baseProgress, totalItems: baseProgress.processedItems, progressPercent: 100 }
        : baseProgress;

  return {
    stageId,
    displayName: STAGE_DISPLAY_NAMES[stageId] ?? stageId,
    order,
    version: diag.version,
    status: diag.status,
    isIncremental: runtimeMeta?.isIncremental ?? false,
    reusedOnRestart: runtimeMeta?.reusedOnRestart ?? false,
    recoveredFromCrash: runtimeMeta?.recoveredFromCrash ?? false,
    startedAtMs: diag.startedAtMs,
    updatedAtMs: diag.updatedAtMs,
    completedAtMs: diag.completedAtMs,
    inputRevision: diag.inputRevision,
    outputRevision: diag.outputRevision,
    retryCount: diag.retryCount,
    progress,
    errorSummary: sanitizeIndexingMessage(diag.lastError, canonicalRoot),
    invalidationReason: sanitizeIndexingMessage(diag.invalidationReason, canonicalRoot),
  };
}

export function buildProjectIndexingSnapshot(
  input: ProjectLifecycleSnapshotInput
): ProjectIndexingSnapshot {
  const knownOrder = [...CANONICAL_STAGE_ORDER];
  const extraStageIds = Object.keys(input.pipelineStatus.stages).filter(
    (id) => !(knownOrder as readonly string[]).includes(id)
  );
  const orderedIds = [...knownOrder, ...extraStageIds];

  const stages: ProjectStageStatusSnapshot[] = [];
  for (let i = 0; i < orderedIds.length; i++) {
    const stageId = orderedIds[i]!;
    const diag = input.pipelineStatus.stages[stageId];
    if (!diag) continue;
    stages.push(
      buildStageStatusSnapshot({
        stageId,
        order: i,
        diag,
        runtimeMeta: input.stageMetaByStageId?.get(stageId),
        canonicalRoot: input.canonicalRoot,
      })
    );
  }

  const completedStages = stages.filter((s) => s.status === "completed").length;
  const overallStatus = deriveOverallProjectStatus({
    closing: input.pipelineStatus.closing,
    stages,
    isInitialIndexing: input.isInitialIndexing,
  });

  const runningStage = stages.find((s) => s.status === "running");
  const queuedStage = stages.find((s) => s.status === "queued");
  const failedStage = stages.find((s) => s.status === "failed");
  const currentStageId =
    runningStage?.stageId ??
    queuedStage?.stageId ??
    failedStage?.stageId ??
    input.pipelineStatus.lastCompletedStage ??
    null;

  const warnings: IndexingWarningItem[] = [];
  const errors: IndexingErrorItem[] = [];

  for (const st of stages) {
    if (st.status === "failed" && st.errorSummary) {
      errors.push({
        stageId: st.stageId,
        message: `${st.displayName} failed: ${st.errorSummary}`,
        retryable: true,
      });
    } else if (st.status === "stale") {
      warnings.push({
        stageId: st.stageId,
        kind: "stale_index",
        count: 1,
        message: `${st.displayName} is stale`,
      });
    } else if (st.status === "cancelled") {
      warnings.push({
        stageId: st.stageId,
        kind: "stage_cancelled",
        count: 1,
        message: `${st.displayName} was cancelled`,
      });
    }

    if (st.progress.failedItems > 0 && st.stageId === "source-parsing") {
      warnings.push({
        stageId: st.stageId,
        kind: "file_syntax_error",
        count: st.progress.failedItems,
        message: `Some files could not be parsed (${st.progress.failedItems})`,
      });
    }
    if (st.progress.skippedItems > 0 && st.stageId === "source-parsing") {
      warnings.push({
        stageId: st.stageId,
        kind: "skipped_oversized",
        count: st.progress.skippedItems,
        message: `Some files were skipped (${st.progress.skippedItems})`,
      });
    }
    if (st.progress.warningsCount > 0 && st.stageId === "dependency-index") {
      warnings.push({
        stageId: st.stageId,
        kind: "unresolved_dependency",
        count: st.progress.warningsCount,
        message: `${st.progress.warningsCount} unresolved or unsupported imports`,
      });
    }
  }

  let updatedAt = Date.now();
  let maxStageUpdated = 0;
  for (const st of stages) {
    if (st.updatedAtMs > maxStageUpdated) {
      maxStageUpdated = st.updatedAtMs;
    }
  }
  if (maxStageUpdated > 0) {
    updatedAt = maxStageUpdated;
  }

  return {
    projectId: input.projectId,
    storageProjectId: input.storageProjectId,
    projectName: input.projectName ?? (path.basename(input.canonicalRoot) || input.canonicalRoot),
    overallStatus,
    isInitialIndexing: input.isInitialIndexing,
    reusedExistingIndex: input.reusedExistingIndex,
    recoveredFromInterruption: input.recoveredFromInterruption,
    completedStages,
    totalStages: stages.length,
    currentStageId,
    startedAt: input.startedAtMs,
    updatedAt,
    readyAt: overallStatus === "ready" ? (input.readyAtMs ?? updatedAt) : input.readyAtMs,
    revision: input.pipelineStatus.currentRevision,
    eventSequence: input.eventSequence,
    stages,
    warnings,
    errors,
  };
}

export function buildLifecycleEventFromSnapshot(params: {
  type: IndexingLifecycleEvent["type"];
  snapshot: ProjectIndexingSnapshot;
  stageId?: string;
  message?: string;
}): IndexingLifecycleEvent {
  const stage = params.stageId
    ? params.snapshot.stages.find((s) => s.stageId === params.stageId)
    : undefined;
  return {
    type: params.type,
    projectId: params.snapshot.projectId,
    storageProjectId: params.snapshot.storageProjectId,
    revision: params.snapshot.revision,
    eventSequence: params.snapshot.eventSequence,
    timestamp: Date.now(),
    overallStatus: params.snapshot.overallStatus,
    isInitialIndexing: params.snapshot.isInitialIndexing,
    completedStages: params.snapshot.completedStages,
    totalStages: params.snapshot.totalStages,
    currentStageId: params.snapshot.currentStageId,
    ...(stage ? { stage } : {}),
    ...(params.type === "indexing_snapshot" ? { snapshot: params.snapshot } : {}),
    ...(params.message ? { message: params.message } : {}),
  };
}

export function buildStageRecordWithCheckpoint(
  rec: StageStateRecord,
  metrics?: Record<string, number> | null,
  previousMeta?: string | null
): string | null {
  if (rec.checkpointMeta) return rec.checkpointMeta;
  if (!metrics && previousMeta) return previousMeta;
  if (!metrics) return null;
  return JSON.stringify(metrics);
}
