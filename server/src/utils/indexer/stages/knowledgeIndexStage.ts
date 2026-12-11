import path from "node:path";
import type { KnowledgeUnitInput, StoredFileRecord } from "../../../native/codetraxisCore";
import { StageCancelledError } from "../stageErrors";
import type {
  ChangeEventInput,
  IndexStage,
  IndexStageContext,
  IndexStageResult,
  InvalidationDecision,
  StageFingerprintContext,
} from "../stageTypes";
import { PROJECT_GRAPH_STAGE_ID } from "./projectGraphStage";
import {
  buildKnowledgeUnitsForFileBatch,
  buildOverviewAndPackageUnits,
  makePackageUnitId,
} from "../knowledge/knowledgeUnitBuilder";
import { KNOWLEDGE_MODEL_VERSION } from "../knowledge/knowledgeTypes";

export const KNOWLEDGE_INDEX_STAGE_ID = "knowledge-index";
export const KNOWLEDGE_INDEX_STAGE_VERSION = 1;
const DEFAULT_KNOWLEDGE_BATCH_SIZE = 100;
const MAX_INCREMENTAL_FILES = 250;

const KNOWLEDGE_EXTENSIONS = new Set([
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
  "json",
  "md",
  "mdx",
  "txt",
]);

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new StageCancelledError(KNOWLEDGE_INDEX_STAGE_ID);
  }
}

function isDocOrCodePath(relPath: string): boolean {
  const base = path.posix.basename(relPath).toLowerCase();
  if (base === "readme" || base === "package.json" || base.startsWith("tsconfig")) {
    return true;
  }
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return KNOWLEDGE_EXTENSIONS.has(base.slice(dot + 1));
}

function matchesKnowledgeChange(change: ChangeEventInput): InvalidationDecision {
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
  if (isDocOrCodePath(change.path)) {
    return {
      invalidate: true,
      affectedPaths: [change.path],
    };
  }
  return { invalidate: false };
}

export interface KnowledgeIndexStageOptions {
  batchSize?: number;
}

export function createKnowledgeIndexStage(options: KnowledgeIndexStageOptions = {}): IndexStage {
  const configuredBatch = Math.max(25, Math.min(250, options.batchSize ?? DEFAULT_KNOWLEDGE_BATCH_SIZE));

  return {
    id: KNOWLEDGE_INDEX_STAGE_ID,
    version: KNOWLEDGE_INDEX_STAGE_VERSION,
    dependencies: [PROJECT_GRAPH_STAGE_ID],
    priority: 30,
    resourceProfile: {
      workloadKind: "mixed",
      estimatedMemoryBytes: 32 * 1024 * 1024,
      maxBatchSize: configuredBatch,
      maxConcurrentStorageOps: 2,
    },
    invalidationPolicy: {
      invalidateOnGitignore: true,
      invalidateOnRescan: true,
      invalidateOnTreeStructureChange: true,
      watchedFiles: ["README.md", "package.json", "tsconfig.json", "jsconfig.json"],
      watchedExtensions: Array.from(KNOWLEDGE_EXTENSIONS),
      matchesChange: ({ change }) => matchesKnowledgeChange(change),
    },
    computeFingerprintInput(context: StageFingerprintContext) {
      const graphOut = context.upstreamOutputs.get(PROJECT_GRAPH_STAGE_ID);
      return {
        stageVersion: KNOWLEDGE_INDEX_STAGE_VERSION,
        knowledgeModelVersion: KNOWLEDGE_MODEL_VERSION,
        graphRevision: graphOut?.outputRevision ?? 0,
        graphFingerprint: graphOut?.inputFingerprint ?? "",
      };
    },
    async execute(ctx: IndexStageContext): Promise<IndexStageResult> {
      checkAbort(ctx.signal);

      const batchSize = Math.max(
        25,
        Math.min(250, ctx.resourceBudget.maxBatchSize || configuredBatch)
      );

      let prevCheckpoint: { knowledgeModelVersion?: number; stageVersion?: number } | null = null;
      if (ctx.previousCheckpointMeta) {
        try {
          prevCheckpoint = JSON.parse(ctx.previousCheckpointMeta) as {
            knowledgeModelVersion?: number;
            stageVersion?: number;
          };
        } catch {
          prevCheckpoint = null;
        }
      }

      const affectedSet = new Set<string>(ctx.invalidationScope.affectedPaths);
      for (const r of ctx.invalidationScope.renames ?? []) {
        if (r.oldPath) affectedSet.add(r.oldPath);
        if (r.newPath) affectedSet.add(r.newPath);
      }

      const shouldRunFull =
        ctx.invalidationScope.fullReset ||
        !prevCheckpoint ||
        prevCheckpoint.knowledgeModelVersion !== KNOWLEDGE_MODEL_VERSION ||
        prevCheckpoint.stageVersion !== KNOWLEDGE_INDEX_STAGE_VERSION ||
        affectedSet.size === 0 ||
        affectedSet.size > MAX_INCREMENTAL_FILES ||
        Array.from(affectedSet).some((p) => {
          const base = path.posix.basename(p).toLowerCase();
          return base === "package.json" || base.startsWith("tsconfig") || base === "jsconfig.json";
        });

      let inserted = 0;
      let updated = 0;
      let unchanged = 0;
      let deleted = 0;
      let warningsCount = 0;
      const warningSamples = new Set<string>();

      const flushBatch = async (filesBatch: StoredFileRecord[]) => {
        checkAbort(ctx.signal);
        const built = await buildKnowledgeUnitsForFileBatch(
          ctx.canonicalRoot,
          ctx.projectId,
          ctx.storage,
          filesBatch,
          ctx.signal
        );
        warningsCount += built.docWarnings.length;
        for (const warning of built.docWarnings) {
          if (warningSamples.size < 100) warningSamples.add(warning);
        }
        const replaceIds = filesBatch.map((f) => f.fileId);
        // Upsert in chunks <= 5000 units per SQLite tx
        if (built.units.length === 0) {
          if (replaceIds.length > 0) {
            const res = await ctx.storage.upsertKnowledgeUnitsBatch(replaceIds, []);
            inserted += res.inserted;
            updated += res.updated;
            unchanged += res.unchanged;
          }
          return;
        }
        for (let i = 0; i < built.units.length; i += 2_000) {
          checkAbort(ctx.signal);
          const unitSlice = built.units.slice(i, i + 2_000);
          const batchReplaceIds = i === 0 ? replaceIds : [];
          const res = await ctx.storage.upsertKnowledgeUnitsBatch(batchReplaceIds, unitSlice);
          inserted += res.inserted;
          updated += res.updated;
          unchanged += res.unchanged;
        }
      };

      if (shouldRunFull) {
        let afterFileId = 0;
        let processedFiles = 0;
        for (;;) {
          checkAbort(ctx.signal);
          const batch = await ctx.storage.listFilesCursor({
            afterFileId,
            limit: batchSize,
          });
          if (batch.length === 0) break;
          afterFileId = batch[batch.length - 1]!.fileId;
          await flushBatch(batch);
          processedFiles += batch.length;
          ctx.reportProgress({
            processedItems: processedFiles,
            createdItems: inserted,
            updatedItems: updated,
            reusedItems: unchanged,
            deletedItems: deleted,
            warningsCount,
            phase: "indexing-knowledge-units",
          });
        }
      } else {
        const affectedPaths = Array.from(affectedSet);
        const targetFilesById = new Map<number, StoredFileRecord>();

        for (let i = 0; i < affectedPaths.length; i += 200) {
          const chunk = affectedPaths.slice(i, i + 200);
          const lookup = await ctx.storage.getFilesByPaths(chunk);
          for (const rec of lookup.records) {
            targetFilesById.set(rec.fileId, rec);
          }
        }

        // An affected directory is only one row in the invalidation scope. Enumerate its
        // persisted subtree in Rust so newly added/renamed descendants cannot be omitted.
        const affectedDirectories = Array.from(targetFilesById.values()).filter(
          (record) => record.entryType === "folder"
        );
        for (const directory of affectedDirectories) {
          let afterFileId = 0;
          for (;;) {
            checkAbort(ctx.signal);
            const page = await ctx.storage.listFilesByPrefixCursor({
              prefix: directory.relativePath,
              afterFileId,
              limit: batchSize,
            });
            if (page.length === 0) break;
            for (const record of page) targetFilesById.set(record.fileId, record);
            afterFileId = page[page.length - 1]!.fileId;
            if (page.length < batchSize) break;
          }
        }

        // Also include parent directories when files inside them change/add/delete
        const parentDirs = new Set<string>();
        for (const p of affectedPaths) {
          const dir = path.posix.dirname(p);
          if (dir && dir !== ".") parentDirs.add(dir);
        }
        if (parentDirs.size > 0) {
          const dirLookup = await ctx.storage.getFilesByPaths(Array.from(parentDirs));
          for (const rec of dirLookup.records) {
            targetFilesById.set(rec.fileId, rec);
          }
        }

        const directIds = Array.from(targetFilesById.keys());
        const importerIdSet = new Set<number>();
        if (directIds.length > 0) {
          let afterImporterFileId = 0;
          for (;;) {
            checkAbort(ctx.signal);
            const revIds = await ctx.storage.findImportersByTargetFileIds(
              directIds,
              200,
              afterImporterFileId
            );
            for (const id of revIds) importerIdSet.add(id);
            if (revIds.length < 200) break;
            afterImporterFileId = revIds[revIds.length - 1]!;
          }
        }
        let afterCandidateImporterId = 0;
        for (;;) {
          checkAbort(ctx.signal);
          const candIds = await ctx.storage.findImportersByCandidatePaths(
            affectedPaths,
            200,
            afterCandidateImporterId
          );
          for (const id of candIds) importerIdSet.add(id);
          if (candIds.length < 200) break;
          afterCandidateImporterId = candIds[candIds.length - 1]!;
        }

        const missingImporterIds = Array.from(importerIdSet).filter((id) => !targetFilesById.has(id));
        if (missingImporterIds.length > 0) {
          // Resolve paths via graph nodes
          for (const impId of missingImporterIds) {
            const gNode = await ctx.storage.getGraphNode(`file:${impId}`);
            if (gNode?.relativePath) {
              const rec = await ctx.storage.getFileByPath(gNode.relativePath);
              if (rec) targetFilesById.set(rec.fileId, rec);
            }
          }
        }

        const toProcess = Array.from(targetFilesById.values());
        for (let i = 0; i < toProcess.length; i += batchSize) {
          await flushBatch(toProcess.slice(i, i + batchSize));
        }
      }

      checkAbort(ctx.signal);
      // Update overview + package units
      const { overviewUnit, packageUnits } = await buildOverviewAndPackageUnits(
        ctx.projectId,
        ctx.storage
      );

      // Ensure external packages found across batches not in top-30 high-degree list also exist cleanly
      const pkgMap = new Map<string, KnowledgeUnitInput>();
      for (const p of packageUnits) pkgMap.set(p.unitId, p);
      // Package units are global knowledge. Reconcile them from the authoritative persisted
      // dependency table on every run so the last removed import cannot leave stale FTS evidence.
      const currentPackageNames = new Set<string>();
      let afterPackageName: string | undefined;
      for (;;) {
        checkAbort(ctx.signal);
        const page = await ctx.storage.listExternalPackagesCursor(afterPackageName, 500);
        for (const pkgName of page) currentPackageNames.add(pkgName);
        if (page.length < 500) break;
        afterPackageName = page[page.length - 1]!;
      }
      for (const [unitId, unit] of pkgMap) {
        if (!currentPackageNames.has(unit.entityId)) pkgMap.delete(unitId);
      }
      for (const pkgName of currentPackageNames) {
        const uid = makePackageUnitId(ctx.projectId, pkgName);
        if (!pkgMap.has(uid)) {
          pkgMap.set(uid, {
            unitId: uid,
            unitType: "external_package",
            entityType: "external_package",
            entityId: pkgName,
            fileId: undefined,
            title: pkgName,
            relativePath: undefined,
            searchableText: pkgName,
            summaryText: `External package ${pkgName}`,
            metadataJson: JSON.stringify({ packageName: pkgName }),
            sourceRefJson: JSON.stringify({ packageName: pkgName }),
            knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
            inputFingerprint: `pkg:${pkgName}:${KNOWLEDGE_MODEL_VERSION}`,
          });
        }
      }

      const globalUnits = [overviewUnit, ...Array.from(pkgMap.values())];
      const globalRes = await ctx.storage.upsertKnowledgeUnitsBatch([], globalUnits);
      inserted += globalRes.inserted;
      updated += globalRes.updated;
      unchanged += globalRes.unchanged;

      const pruneRes = await ctx.storage.pruneStaleKnowledgeUnits(
        KNOWLEDGE_MODEL_VERSION,
        globalUnits.map((u) => u.unitId)
      );
      deleted += pruneRes.deleted;

      const stats = await ctx.storage.getKnowledgeIndexStats();

      return {
        outputRevision: ctx.inputRevision,
        checkpointMeta: JSON.stringify({
          stageVersion: KNOWLEDGE_INDEX_STAGE_VERSION,
          knowledgeModelVersion: KNOWLEDGE_MODEL_VERSION,
          totalUnits: stats.totalUnits,
          fts5Enabled: stats.fts5Enabled,
          warnings: Array.from(warningSamples),
          warningsTruncated: warningsCount > warningSamples.size,
          updatedAtMs: Date.now(),
        }),
        metrics: {
          modeFull: shouldRunFull ? 1 : 0,
          inserted,
          updated,
          unchanged,
          deleted,
          totalUnits: stats.totalUnits,
          trackedFiles: stats.trackedFiles,
          fts5Enabled: stats.fts5Enabled ? 1 : 0,
          warningsCount,
        },
      };
    },
  };
}
