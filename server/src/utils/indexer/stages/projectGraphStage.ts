import path from "node:path";
import { StageCancelledError } from "../stageErrors";
import type {
  ChangeEventInput,
  IndexStage,
  IndexStageContext,
  IndexStageResult,
  InvalidationDecision,
  StageFingerprintContext,
} from "../stageTypes";
import { DEPENDENCY_INDEX_STAGE_ID } from "./dependencyIndexStage";
import { REFERENCE_INDEX_STAGE_ID } from "./referenceIndexStage";

export const PROJECT_GRAPH_STAGE_ID = "project-graph";
export const PROJECT_GRAPH_STAGE_VERSION = 1;
const DEFAULT_GRAPH_BATCH_SIZE = 500;
const MAX_INCREMENTAL_PATHS = 500;

const CODE_RELEVANT_EXTENSIONS = new Set([
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
  "json",
]);

export interface ProjectGraphStageOptions {
  batchSize?: number;
}

function isConfigFilePath(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  return (
    base === "package.json" ||
    base === "tsconfig.json" ||
    base === "jsconfig.json" ||
    /^tsconfig\..+\.json$/i.test(base)
  );
}

function normalizeExtension(relPath: string): string {
  const base = path.posix.basename(relPath);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new StageCancelledError(PROJECT_GRAPH_STAGE_ID);
  }
}

function matchesGraphChange(change: ChangeEventInput): InvalidationDecision {
  if (
    change.kind === "add" ||
    change.kind === "addDir" ||
    change.kind === "unlink" ||
    change.kind === "unlinkDir" ||
    change.kind === "rename" ||
    change.kind === "rescan"
  ) {
    return {
      invalidate: true,
      affectedPaths: change.oldPath ? [change.oldPath, change.path] : [change.path],
      renames:
        change.kind === "rename" && change.oldPath
          ? [{ oldPath: change.oldPath, newPath: change.path }]
          : undefined,
    };
  }

  if (isConfigFilePath(change.path)) {
    return {
      invalidate: true,
      affectedPaths: [change.path],
    };
  }

  const ext = normalizeExtension(change.path);
  if (CODE_RELEVANT_EXTENSIONS.has(ext)) {
    return {
      invalidate: true,
      affectedPaths: [change.path],
    };
  }

  // Content edits to unrelated files (e.g. README.md, assets) do not change graph topology.
  return { invalidate: false };
}

export function createProjectGraphStage(options: ProjectGraphStageOptions = {}): IndexStage {
  const configuredBatchSize = Math.max(50, Math.min(1_000, options.batchSize ?? DEFAULT_GRAPH_BATCH_SIZE));

  return {
    id: PROJECT_GRAPH_STAGE_ID,
    version: PROJECT_GRAPH_STAGE_VERSION,
    dependencies: [DEPENDENCY_INDEX_STAGE_ID, REFERENCE_INDEX_STAGE_ID],
    priority: 40,
    resourceProfile: {
      workloadKind: "io",
      estimatedMemoryBytes: 16 * 1024 * 1024,
      maxBatchSize: configuredBatchSize,
      maxConcurrentStorageOps: 1,
    },
    invalidationPolicy: {
      invalidateOnGitignore: true,
      invalidateOnRescan: true,
      invalidateOnTreeStructureChange: true,
      watchedFiles: ["package.json", "tsconfig.json", "jsconfig.json"],
      watchedExtensions: Array.from(CODE_RELEVANT_EXTENSIONS),
      matchesChange: ({ change }) => matchesGraphChange(change),
    },
    computeFingerprintInput(context: StageFingerprintContext) {
      const depUpstream = context.upstreamOutputs.get(DEPENDENCY_INDEX_STAGE_ID);
      const refUpstream = context.upstreamOutputs.get(REFERENCE_INDEX_STAGE_ID);
      return {
        stageVersion: PROJECT_GRAPH_STAGE_VERSION,
        dependencyStageRevision: depUpstream?.outputRevision ?? 0,
        dependencyStageFingerprint: depUpstream?.inputFingerprint ?? "",
        referenceStageRevision: refUpstream?.outputRevision ?? 0,
        referenceStageFingerprint: refUpstream?.inputFingerprint ?? "",
      };
    },
    async execute(ctx: IndexStageContext): Promise<IndexStageResult> {
      checkAbort(ctx.signal);

      const batchSize = Math.max(
        50,
        Math.min(1_000, ctx.resourceBudget.maxBatchSize || configuredBatchSize)
      );

      let prevCheckpoint: { graphVersion?: number } | null = null;
      if (ctx.previousCheckpointMeta) {
        try {
          prevCheckpoint = JSON.parse(ctx.previousCheckpointMeta) as { graphVersion?: number };
        } catch {
          prevCheckpoint = null;
        }
      }

      const affectedSet = new Set<string>(ctx.invalidationScope.affectedPaths);
      for (const r of ctx.invalidationScope.renames ?? []) {
        if (r.oldPath) affectedSet.add(r.oldPath);
        if (r.newPath) affectedSet.add(r.newPath);
      }

      const hasConfigChange = Array.from(affectedSet).some(isConfigFilePath);
      const shouldRunFull =
        ctx.invalidationScope.fullReset ||
        !prevCheckpoint ||
        prevCheckpoint.graphVersion !== PROJECT_GRAPH_STAGE_VERSION ||
        affectedSet.size === 0 ||
        affectedSet.size > MAX_INCREMENTAL_PATHS ||
        hasConfigChange;

      let inserted = 0;
      let updated = 0;
      let unchanged = 0;
      let deletedStale = 0;
      let processed = 0;

      if (shouldRunFull) {
        let afterFileId = 0;
        for (;;) {
          checkAbort(ctx.signal);
          const candidateIds = await ctx.storage.listGraphStateCandidatesCursor(
            afterFileId,
            batchSize
          );
          if (candidateIds.length === 0) break;

          const res = await ctx.storage.syncGraphFileStatesBatch(
            candidateIds,
            PROJECT_GRAPH_STAGE_VERSION
          );
          inserted += res.inserted;
          updated += res.updated;
          unchanged += res.unchanged;
          deletedStale += res.deletedStale;
          processed += res.processed;

          afterFileId = candidateIds[candidateIds.length - 1];
          ctx.reportProgress({
            processedItems: processed,
            createdItems: inserted,
            updatedItems: updated,
            deletedItems: deletedStale,
            reusedItems: unchanged,
            phase: "sync_full_graph_state",
          });
        }
      } else {
        const affectedPaths = Array.from(affectedSet);
        const targetFileIdSet = new Set<number>();

        // 1. Lookup file records for directly affected paths
        for (let i = 0; i < affectedPaths.length; i += 500) {
          checkAbort(ctx.signal);
          const chunk = affectedPaths.slice(i, i + 500);
          const lookup = await ctx.storage.getFilesByPaths(chunk);
          for (const rec of lookup.records) {
            targetFileIdSet.add(rec.fileId);
          }
        }

        // 2. Include importers whose resolved/candidate dependencies pointed to moved/deleted/changed targets
        const directIds = Array.from(targetFileIdSet);
        if (directIds.length > 0) {
          let afterImporterFileId = 0;
          for (;;) {
            checkAbort(ctx.signal);
            const depImporters = await ctx.storage.findImportersByTargetFileIds(
              directIds,
              1_000,
              afterImporterFileId
            );
            for (const id of depImporters) targetFileIdSet.add(id);
            if (depImporters.length < 1_000) break;
            afterImporterFileId = depImporters[depImporters.length - 1];
          }
        }
        let afterCandidateImporterFileId = 0;
        for (;;) {
          checkAbort(ctx.signal);
          const candidateImporters = await ctx.storage.findImportersByCandidatePaths(
            affectedPaths,
            1_000,
            afterCandidateImporterFileId
          );
          for (const id of candidateImporters) targetFileIdSet.add(id);
          if (candidateImporters.length < 1_000) break;
          afterCandidateImporterFileId = candidateImporters[candidateImporters.length - 1];
        }

        const allIds = Array.from(targetFileIdSet);
        for (let i = 0; i < allIds.length; i += batchSize) {
          checkAbort(ctx.signal);
          const chunk = allIds.slice(i, i + batchSize);
          const res = await ctx.storage.syncGraphFileStatesBatch(
            chunk,
            PROJECT_GRAPH_STAGE_VERSION
          );
          inserted += res.inserted;
          updated += res.updated;
          unchanged += res.unchanged;
          deletedStale += res.deletedStale;
          processed += res.processed;

          ctx.reportProgress({
            processedItems: processed,
            totalItems: allIds.length,
            createdItems: inserted,
            updatedItems: updated,
            deletedItems: deletedStale,
            reusedItems: unchanged,
            phase: "sync_incremental_graph_state",
          });
        }
      }

      checkAbort(ctx.signal);
      const stats = await ctx.storage.getGraphStats();
      const verify = await ctx.storage.verifyProjectGraph(PROJECT_GRAPH_STAGE_VERSION);

      const checkpointMeta = JSON.stringify({
        graphVersion: PROJECT_GRAPH_STAGE_VERSION,
        mode: shouldRunFull ? "full" : "incremental",
        totalNodes: stats.totalNodeCount,
        totalEdges: stats.totalEdgeCount,
        valid: verify.valid,
        updatedAtMs: Date.now(),
      });

      return {
        outputRevision: ctx.inputRevision,
        checkpointMeta,
        metrics: {
          modeFull: shouldRunFull ? 1 : 0,
          inserted,
          updated,
          unchanged,
          deletedStale,
          processed,
          totalNodes: stats.totalNodeCount,
          totalEdges: stats.totalEdgeCount,
          unresolvedDependencies: stats.unresolvedDependencyCount,
          valid: verify.valid ? 1 : 0,
        },
      };
    },
  };
}
