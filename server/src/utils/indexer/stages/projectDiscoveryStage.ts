import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  getEntryMetadata,
  scanProject,
  scanSubtree,
  type FileUpsertInput,
  type ScanEntry,
  type ScanNode,
} from "../../../native/codetraxisCore";
import { loadGitignore } from "../../file/gitignoreLoader";
import type { ProjectTreeSnapshot } from "../../tree/projectTreeSnapshot";
import { IncompleteInputError, StageCancelledError } from "../stageErrors";
import {
  findManagedSkillBundleRoot,
  findManagedSkillCandidateRoot,
  getManagedSkillBundleRoots,
  isManagedSkillMetadataPath,
} from "../../../skills/managedSkillBundles";
import type {
  IndexStage,
  IndexStageContext,
  IndexStageResult,
  StageChangeContext,
} from "../stageTypes";

export const PROJECT_DISCOVERY_STAGE_ID = "project-discovery";
export const PROJECT_DISCOVERY_STAGE_VERSION = 3;

export type SnapshotLookup = (canonicalRoot: string) => ProjectTreeSnapshot | null | undefined;

export interface ProjectDiscoveryStageOptions {
  /** Optional provider supplying an already-initialized ProjectTreeSnapshot from IncrementalTreeEngine. */
  getSnapshot?: SnapshotLookup;
}

const DEFAULT_EXCLUDED_SEGMENTS = new Set(["node_modules", ".git", ".DS_Store"]);

function isAlwaysExcludedRelPath(relPath: string): boolean {
  const parts = relPath.split("/");
  for (const part of parts) {
    if (DEFAULT_EXCLUDED_SEGMENTS.has(part)) {
      return true;
    }
  }
  return (
    relPath.endsWith(".sock") ||
    relPath.endsWith(".socket") ||
    relPath.includes("com.apple.launchd.")
  );
}

function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) {
    return false;
  }
  if (relPath.startsWith("/") || relPath.endsWith("/")) {
    return false;
  }
  for (const seg of relPath.split("/")) {
    if (!seg || seg === "." || seg === "..") {
      return false;
    }
  }
  return true;
}

function toParentDir(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? "" : relPath.slice(0, idx);
}

function toExtension(fileName: string, entryType: "file" | "folder"): string {
  if (entryType === "folder") return "";
  const ext = path.posix.extname(fileName);
  return ext.startsWith(".") ? ext.slice(1).toLowerCase() : "";
}

function fromScanEntry(entry: ScanEntry, revision: number): FileUpsertInput {
  const entryType = entry.type === "folder" ? "folder" : "file";
  return {
    relativePath: entry.path,
    fileName: entry.name,
    parentDir: toParentDir(entry.path),
    extension: toExtension(entry.name, entryType),
    entryType,
    sizeBytes: entryType === "folder" ? 0 : Math.max(0, Math.trunc(entry.size ?? 0)),
    modifiedMs: Math.round(entry.modifiedMs ?? 0),
    contentHash: entry.contentHash ?? null,
    lastObservedRevision: revision,
  };
}

function fromScanNode(node: ScanNode, revision: number): FileUpsertInput {
  const entryType = node.type === "folder" ? "folder" : "file";
  return {
    relativePath: node.path,
    fileName: node.name,
    parentDir: toParentDir(node.path),
    extension: toExtension(node.name, entryType),
    entryType,
    sizeBytes: entryType === "folder" ? 0 : Math.max(0, Math.trunc(node.size ?? 0)),
    modifiedMs: Math.round(node.modifiedMs ?? 0),
    contentHash: node.contentHash ?? null,
    lastObservedRevision: revision,
  };
}

function hashFileIfExists(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 512 * 1024) {
      return stat.isFile() ? `large:${stat.size}` : "missing";
    }
    const buf = fs.readFileSync(filePath);
    return crypto.createHash("sha256").update(buf).digest("hex");
  } catch {
    return "missing";
  }
}

function fingerprintSnapshot(snapshot: ProjectTreeSnapshot | null | undefined): string {
  if (!snapshot) return "snapshot-unavailable";
  const hash = crypto.createHash("sha256");
  hash.update(snapshot.isScanComplete() ? "complete\0" : "incomplete\0");
  const nodes = Array.from(snapshot.getNodesByPath().values()).sort((a, b) =>
    a.path.localeCompare(b.path)
  );
  for (const node of nodes) {
    hash.update(node.path);
    hash.update("\0");
    hash.update(node.type);
    hash.update("\0");
    hash.update(String(node.size ?? ""));
    hash.update("\0");
    hash.update(String(node.modifiedMs ?? ""));
    hash.update("\0");
    hash.update(node.contentHash ?? "");
    hash.update("\n");
  }
  for (const issue of snapshot.getScanIssues()) {
    hash.update(`issue\0${issue.path}\0${issue.kind}\0${issue.message}\n`);
  }
  return hash.digest("hex");
}

export function createProjectDiscoveryStage(
  options: ProjectDiscoveryStageOptions = {}
): IndexStage {
  const ignoreCache = new Map<string, ReturnType<typeof loadGitignore>>();

  const getIgnoreMatcher = (canonicalRoot: string) => {
    let ig = ignoreCache.get(canonicalRoot);
    if (!ig) {
      ig = loadGitignore(canonicalRoot);
      ignoreCache.set(canonicalRoot, ig);
    }
    return ig;
  };

  const throwIfAborted = (ctx: IndexStageContext) => {
    if (ctx.signal.aborted) {
      throw new StageCancelledError(
        PROJECT_DISCOVERY_STAGE_ID,
        ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "cancelled"
      );
    }
  };

  return {
    id: PROJECT_DISCOVERY_STAGE_ID,
    version: PROJECT_DISCOVERY_STAGE_VERSION,
    dependencies: [],
    priority: 100,
    resourceProfile: {
      workloadKind: "io",
      estimatedMemoryBytes: 16 * 1024 * 1024,
      maxBatchSize: 2_000,
      maxConcurrentStorageOps: 4,
    },
    invalidationPolicy: {
      invalidateOnGitignore: true,
      invalidateOnRescan: true,
      matchesChange: ({ canonicalRoot, change }: StageChangeContext) => {
        if (change.kind === "rescan") {
          return {
            invalidate: true,
            fullReset: true,
            reason: "Filesystem rescan requested",
          };
        }

        let rel = change.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        if (!rel) return { invalidate: false };

        // The ownership marker changes the indexing status of the complete
        // installer-owned subtree, not only metadata.json itself.
        if (isManagedSkillMetadataPath(rel)) {
          rel = findManagedSkillCandidateRoot(rel) ?? rel;
        }

        if (rel === ".gitignore" || rel.endsWith("/.gitignore")) {
          ignoreCache.delete(canonicalRoot);
          return {
            invalidate: true,
            fullReset: true,
            reason: `.gitignore modified (${rel})`,
          };
        }

        if (isAlwaysExcludedRelPath(rel)) {
          return { invalidate: false };
        }

        if (!isSafeRelativePath(rel)) {
          return { invalidate: false };
        }

        // Unlink events may reflect files deleted right before gitignore check, always handle them;
        // for adds/changes, skip files ignored by .gitignore so build artifacts never cause churn.
        if (change.kind === "add" || change.kind === "addDir" || change.kind === "change") {
          const ig = getIgnoreMatcher(canonicalRoot);
          if (ig.ignores(rel)) {
            return { invalidate: false };
          }
        }

        const affectedPaths = [rel];
        const renames: Array<{ oldPath: string; newPath: string }> = [];
        if (change.kind === "rename" && change.oldPath) {
          const oldRel = change.oldPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
          if (isSafeRelativePath(oldRel) && !isAlwaysExcludedRelPath(oldRel)) {
            affectedPaths.push(oldRel);
            renames.push({ oldPath: oldRel, newPath: rel });
          }
        }

        return {
          invalidate: true,
          fullReset: false,
          affectedPaths,
          renames,
          reason: `Discovery ${change.kind}: ${rel}`,
        };
      },
    },

    computeFingerprintInput: ({ canonicalRoot }) => {
      // Deterministic config & .gitignore digest without file timestamps.
      return {
        scannerEngine: "rust-walker-v1",
        respectGitignore: true,
        includeHidden: true,
        followSymlinks: false,
        rootGitignoreHash: hashFileIfExists(path.join(canonicalRoot, ".gitignore")),
        filesystemSnapshotFingerprint: fingerprintSnapshot(options.getSnapshot?.(canonicalRoot)),
      };
    },

    execute: async (ctx: IndexStageContext): Promise<IndexStageResult> => {
      throwIfAborted(ctx);
      ignoreCache.delete(ctx.canonicalRoot);

      const batchSize = Math.max(1, Math.min(ctx.resourceBudget.maxBatchSize, 10_000));
      const scope = ctx.invalidationScope;
      const canRunIncremental =
        ctx.previousOutputRevision > 0 &&
        !scope.fullReset &&
        scope.affectedPaths.length > 0 &&
        scope.affectedPaths.length <= batchSize;

      if (canRunIncremental) {
        const managedRoots = getManagedSkillBundleRoots(ctx.canonicalRoot);
        let upserts: FileUpsertInput[] = [];
        const deletePrefixes: string[] = [];
        const handledRenamePaths = new Set<string>();
        let inserted = 0;
        let updated = 0;
        let unchanged = 0;
        let deleted = 0;
        let renamedCount = 0;

        const flushUpserts = async () => {
          if (upserts.length === 0) return;
          throwIfAborted(ctx);
          const batch = upserts;
          upserts = [];
          const res = await ctx.storage.upsertFilesBatch(batch);
          inserted += res.inserted;
          updated += res.updated;
          unchanged += res.unchanged;
        };

        const flushDeletes = async () => {
          if (deletePrefixes.length === 0) return;
          throwIfAborted(ctx);
          const batch = deletePrefixes.splice(0, deletePrefixes.length);
          const res = await ctx.storage.deleteFilesByPrefix(batch);
          deleted += res.deleted;
        };

        // 1. Handle explicit rename pairs first to preserve fileId where safe.
        for (const pair of scope.renames ?? []) {
          throwIfAborted(ctx);
          if (!isSafeRelativePath(pair.oldPath) || !isSafeRelativePath(pair.newPath)) {
            continue;
          }
          handledRenamePaths.add(pair.oldPath);
          handledRenamePaths.add(pair.newPath);

          const managedNewRoot = findManagedSkillBundleRoot(ctx.canonicalRoot, pair.newPath);
          if (managedNewRoot) {
            deletePrefixes.push(pair.oldPath, managedNewRoot);
            continue;
          }

          const meta = getEntryMetadata(ctx.canonicalRoot, pair.newPath);
          if (!meta) {
            deletePrefixes.push(pair.oldPath, pair.newPath);
            continue;
          }

          if (meta.type === "file") {
            const moved = await ctx.storage.renameStoredFile(
              pair.oldPath,
              meta.path,
              meta.name,
              toParentDir(meta.path),
              toExtension(meta.name, "file"),
              ctx.inputRevision
            );
            if (moved) {
              renamedCount++;
              // Ensure size/modifiedMs also match latest disk state
              upserts.push(fromScanNode(meta, ctx.inputRevision));
            } else {
              upserts.push(fromScanNode(meta, ctx.inputRevision));
            }
          } else {
            // Directory rename: purge old subtree and index renamed subtree atomically
            deletePrefixes.push(pair.oldPath);
            upserts.push(fromScanNode(meta, ctx.inputRevision));
            const sub = await scanSubtree(ctx.canonicalRoot, meta.path, {
              respectGitignore: true,
              includeEntries: true,
              exclude: managedRoots,
            });
            for (const entry of sub.entries ?? []) {
              upserts.push(fromScanEntry(entry, ctx.inputRevision));
              if (upserts.length >= batchSize) {
                await flushUpserts();
              }
            }
            renamedCount++;
          }
        }

        // 2. Process affected add/change/unlink/addDir/unlinkDir paths.
        for (const relPath of scope.affectedPaths) {
          throwIfAborted(ctx);
          if (handledRenamePaths.has(relPath) || !isSafeRelativePath(relPath)) {
            continue;
          }

          const managedRoot = findManagedSkillBundleRoot(ctx.canonicalRoot, relPath);
          if (managedRoot) {
            deletePrefixes.push(managedRoot);
            continue;
          }

          const meta = getEntryMetadata(ctx.canonicalRoot, relPath);
          if (!meta) {
            deletePrefixes.push(relPath);
            if (deletePrefixes.length >= batchSize) {
              await flushDeletes();
            }
            continue;
          }

          if (meta.type === "file") {
            upserts.push(fromScanNode(meta, ctx.inputRevision));
            if (upserts.length >= batchSize) {
              await flushUpserts();
            }
          } else {
            upserts.push(fromScanNode(meta, ctx.inputRevision));
            const sub = await scanSubtree(ctx.canonicalRoot, meta.path, {
              respectGitignore: true,
              includeEntries: true,
              exclude: managedRoots,
            });
            for (const entry of sub.entries ?? []) {
              upserts.push(fromScanEntry(entry, ctx.inputRevision));
              if (upserts.length >= batchSize) {
                await flushUpserts();
              }
            }
          }
        }

        await flushDeletes();
        await flushUpserts();

        const checkpointMeta = JSON.stringify({
          mode: "incremental",
          affectedCount: scope.affectedPaths.length,
          inserted,
          updated,
          unchanged,
          deleted,
          renamedCount,
        });

        return {
          outputRevision: ctx.inputRevision,
          checkpointMeta,
          metrics: { inserted, updated, unchanged, deleted, renamedCount },
        };
      }

      // Initial Discovery or Full Rescan Mode
      let batch: FileUpsertInput[] = [];
      let totalProcessed = 0;
      let totalFiles = 0;
      let totalFolders = 0;
      let inserted = 0;
      let updated = 0;
      let unchanged = 0;
      let usedSnapshot = false;
      let scanComplete = true;
      let scanIssues: readonly { path: string; kind: string; message: string }[] = [];

      let knownTotal: number | undefined;
      const existingSnapshot =
        !scope.fullReset && ctx.previousOutputRevision === 0
          ? options.getSnapshot?.(ctx.canonicalRoot)
          : null;
      if (existingSnapshot && existingSnapshot.size() > 0) {
        knownTotal = existingSnapshot.size();
      }

      const flushChunk = async () => {
        if (batch.length === 0) return;
        throwIfAborted(ctx);
        const chunk = batch;
        batch = [];
        const res = await ctx.storage.upsertFilesBatch(chunk);
        inserted += res.inserted;
        updated += res.updated;
        unchanged += res.unchanged;
        totalProcessed += res.processed;
        ctx.reportProgress({
          processedItems: totalProcessed,
          totalItems: knownTotal ?? null,
          createdItems: inserted,
          updatedItems: updated,
          reusedItems: unchanged,
          phase: "persisting_discovery",
        });
      };

      if (existingSnapshot && existingSnapshot.size() > 0) {
        usedSnapshot = true;
        scanComplete = existingSnapshot.isScanComplete();
        scanIssues = existingSnapshot.getScanIssues();
        for (const node of existingSnapshot.getNodesByPath().values()) {
          throwIfAborted(ctx);
          if (!isSafeRelativePath(node.path) || isAlwaysExcludedRelPath(node.path)) {
            continue;
          }
          if (findManagedSkillBundleRoot(ctx.canonicalRoot, node.path)) continue;
          if (node.type === "folder") totalFolders++;
          else totalFiles++;

          batch.push({
            relativePath: node.path,
            fileName: node.name,
            parentDir: node.parentPath,
            extension: toExtension(node.name, node.type),
            entryType: node.type,
            sizeBytes: node.type === "folder" ? 0 : Math.max(0, Math.trunc(node.size ?? 0)),
            modifiedMs: Math.round(node.modifiedMs ?? 0),
            contentHash: node.contentHash ?? null,
            lastObservedRevision: ctx.inputRevision,
          });
          if (batch.length >= batchSize) {
            await flushChunk();
          }
        }
      } else {
        const scanResult = await scanProject(ctx.canonicalRoot, {
          respectGitignore: true,
          includeHidden: true,
          followSymlinks: false,
          includeEntries: true,
          includeTree: false,
          includeContentHashes: true,
          exclude: getManagedSkillBundleRoots(ctx.canonicalRoot),
        });
        throwIfAborted(ctx);
        scanComplete = scanResult.complete;
        scanIssues = scanResult.issues;

        const entries = scanResult.entries ?? [];
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry.type === "folder") totalFolders++;
          else totalFiles++;

          batch.push(fromScanEntry(entry, ctx.inputRevision));
          if (batch.length >= batchSize) {
            await flushChunk();
          }
        }
      }

      await flushChunk();

      throwIfAborted(ctx);
      if (!scanComplete) {
        const sample = scanIssues
          .slice(0, 3)
          .map((issue) => `${issue.path || "."} (${issue.kind})`)
          .join(", ");
        throw new IncompleteInputError(
          PROJECT_DISCOVERY_STAGE_ID,
          `${scanIssues.length} filesystem location(s) could not be inspected${sample ? `: ${sample}` : ""}; stale records were preserved and pruning was skipped`
        );
      }
      // Prune entries no longer present or newly ignored on full rescan / reopen sync
      const pruned = await ctx.storage.pruneFilesBeforeRevision(ctx.inputRevision);

      const checkpointMeta = JSON.stringify({
        mode: usedSnapshot ? "initial_snapshot" : "full_scan",
        totalFiles,
        totalFolders,
        inserted,
        updated,
        unchanged,
        pruned,
      });

      return {
        outputRevision: ctx.inputRevision,
        checkpointMeta,
        metrics: { totalFiles, totalFolders, inserted, updated, unchanged, pruned },
      };
    },
  };
}
