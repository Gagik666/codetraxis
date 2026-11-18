import type {
  FileClassificationInput,
  StoredClassificationRecord,
  StoredFileRecord,
} from "../../../native/codetraxisCore";
import { StageCancelledError } from "../stageErrors";
import type { IndexStage, IndexStageContext, IndexStageResult } from "../stageTypes";
import { PROJECT_DISCOVERY_STAGE_ID } from "./projectDiscoveryStage";
import {
  classifyFileMetadata,
  computeFileClassificationFingerprint,
  FILE_CLASSIFIER_VERSION,
} from "./fileClassifier";

export const FILE_CLASSIFICATION_STAGE_ID = "file-classification";

export interface FileClassificationStageOptions {
  /** Overrides classifier rules version (defaults to FILE_CLASSIFIER_VERSION = 1). */
  classifierVersion?: number;
  /** Allows injecting a custom pure classifier wrapper for testing version bumps. */
  classifyFn?: typeof classifyFileMetadata;
}

export function createFileClassificationStage(
  options: FileClassificationStageOptions = {}
): IndexStage {
  const classifierVersion = options.classifierVersion ?? FILE_CLASSIFIER_VERSION;
  const classify = options.classifyFn ?? classifyFileMetadata;

  const throwIfAborted = (ctx: IndexStageContext) => {
    if (ctx.signal.aborted) {
      throw new StageCancelledError(
        FILE_CLASSIFICATION_STAGE_ID,
        ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "cancelled"
      );
    }
  };

  async function processFileBatch(
    ctx: IndexStageContext,
    files: StoredFileRecord[]
  ): Promise<{
    scanned: number;
    reused: number;
    toUpsert: FileClassificationInput[];
  }> {
    const fileRecords = files.filter((f) => f.entryType === "file");
    if (fileRecords.length === 0) {
      return { scanned: 0, reused: 0, toUpsert: [] };
    }

    const fileIds = fileRecords.map((f) => f.fileId);
    const existingList = await ctx.storage.getClassificationsByFileIds(fileIds);
    const existingById = new Map<number, StoredClassificationRecord>();
    for (const rec of existingList) {
      existingById.set(rec.fileId, rec);
    }

    let reused = 0;
    const toUpsert: FileClassificationInput[] = [];

    for (const file of fileRecords) {
      const fp = computeFileClassificationFingerprint(
        {
          relativePath: file.relativePath,
          fileName: file.fileName,
          extension: file.extension,
          entryType: file.entryType,
        },
        classifierVersion
      );

      const prev = existingById.get(file.fileId);
      if (
        prev &&
        prev.classifierVersion === classifierVersion &&
        prev.inputFingerprint === fp
      ) {
        reused++;
        continue;
      }

      const classified = classify(
        {
          relativePath: file.relativePath,
          fileName: file.fileName,
          extension: file.extension,
          entryType: file.entryType,
        },
        classifierVersion
      );

      toUpsert.push({
        fileId: file.fileId,
        classifierVersion: classified.classifierVersion,
        fileRole: classified.fileRole,
        language: classified.language,
        artifactKind: classified.artifactKind,
        isGenerated: classified.isGenerated,
        isDeclaration: classified.isDeclaration,
        isTest: classified.isTest,
        isConfiguration: classified.isConfiguration,
        confidence: classified.confidence,
        classificationReason: classified.classificationReason,
        inputFingerprint: fp,
      });
    }

    return {
      scanned: fileRecords.length,
      reused,
      toUpsert,
    };
  }

  return {
    id: FILE_CLASSIFICATION_STAGE_ID,
    version: classifierVersion,
    dependencies: [PROJECT_DISCOVERY_STAGE_ID],
    priority: 90,
    resourceProfile: {
      workloadKind: "mixed",
      estimatedMemoryBytes: 12 * 1024 * 1024,
      maxBatchSize: 2_000,
      maxConcurrentStorageOps: 4,
    },
    invalidationPolicy: {
      invalidateOnGitignore: true,
      invalidateOnRescan: true,
      // Triggered cleanly via upstream 'project-discovery' dependency or explicit version bump.
    },
    computeFingerprintInput: ({ upstreamOutputs }) => {
      const discovery = upstreamOutputs.get(PROJECT_DISCOVERY_STAGE_ID);
      return {
        classifierVersion,
        discoveryStageVersion: discovery?.stageVersion ?? 0,
        discoveryOutputRevision: discovery?.outputRevision ?? 0,
      };
    },

    execute: async (ctx: IndexStageContext): Promise<IndexStageResult> => {
      throwIfAborted(ctx);
      const batchSize = Math.max(1, Math.min(ctx.resourceBudget.maxBatchSize, 2_000));
      const scope = ctx.invalidationScope;

      let prevVersion = 0;
      if (ctx.previousCheckpointMeta) {
        try {
          const parsed = JSON.parse(ctx.previousCheckpointMeta) as {
            classifierVersion?: number;
          };
          prevVersion = parsed.classifierVersion ?? 0;
        } catch {
          prevVersion = 0;
        }
      }

      const canRunIncremental =
        ctx.previousOutputRevision > 0 &&
        prevVersion === classifierVersion &&
        !scope.fullReset &&
        scope.affectedPaths.length > 0 &&
        scope.affectedPaths.length <= batchSize;

      let examined = 0;
      let reused = 0;
      let inserted = 0;
      let updated = 0;
      let unchanged = 0;

      if (canRunIncremental) {
        const lookup = await ctx.storage.getFilesByPaths(scope.affectedPaths);
        throwIfAborted(ctx);

        const result = await processFileBatch(ctx, lookup.records);
        examined = result.scanned;
        reused = result.reused;

        if (result.toUpsert.length > 0) {
          throwIfAborted(ctx);
          const writeRes = await ctx.storage.upsertClassificationsBatch(result.toUpsert);
          inserted += writeRes.inserted;
          updated += writeRes.updated;
          unchanged += writeRes.unchanged;
        }

        return {
          outputRevision: ctx.inputRevision,
          checkpointMeta: JSON.stringify({
            mode: "incremental",
            classifierVersion,
            examined,
            reused,
            inserted,
            updated,
            unchanged,
          }),
          metrics: { examined, reused, inserted, updated, unchanged },
        };
      }

      // Full / Cursor-Paginated Classification (bounded memory streaming from SQLite files)
      let afterFileId = 0;
      while (true) {
        throwIfAborted(ctx);
        const page = await ctx.storage.listFilesCursor({
          afterFileId,
          limit: batchSize,
          entryType: "file",
        });

        if (page.length === 0) {
          break;
        }

        afterFileId = page[page.length - 1].fileId;
        const result = await processFileBatch(ctx, page);
        examined += result.scanned;
        reused += result.reused;

        if (result.toUpsert.length > 0) {
          throwIfAborted(ctx);
          const writeRes = await ctx.storage.upsertClassificationsBatch(result.toUpsert);
          inserted += writeRes.inserted;
          updated += writeRes.updated;
          unchanged += writeRes.unchanged;
        }

        ctx.reportProgress({
          processedItems: examined,
          createdItems: inserted,
          updatedItems: updated,
          reusedItems: reused + unchanged,
          phase: "classifying_files",
        });

        if (page.length < batchSize) {
          break;
        }
      }

      return {
        outputRevision: ctx.inputRevision,
        checkpointMeta: JSON.stringify({
          mode: "full_cursor",
          classifierVersion,
          examined,
          reused,
          inserted,
          updated,
          unchanged,
        }),
        metrics: { examined, reused, inserted, updated, unchanged },
      };
    },
  };
}
