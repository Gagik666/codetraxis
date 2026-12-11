import { createHash } from "node:crypto";
import path from "node:path";
import type {
  FileReferenceBundleInput,
  ReferenceIndexFileRecord,
  StoredDependencyRecord,
  StoredModuleExportRecord,
  StoredParseResultRecord,
  StoredSymbolRecord,
  SymbolReferenceInput,
} from "../../../native/codetraxisCore";
import {
  MAX_DECOMPRESSED_AST_BYTES,
  type NormalizedAstDocument,
} from "../parsers/parserTypes";
import {
  AstArtifactValidationError,
  decodeValidatedAstArtifact,
} from "../parsers/validatedAstArtifact";
import { StageCancelledError } from "../stageErrors";
import type {
  ChangeEventInput,
  IndexStage,
  IndexStageContext,
  IndexStageResult,
  InvalidationDecision,
  StageFingerprintContext,
} from "../stageTypes";
import {
  computeFileExportSurfaceFingerprint,
  extractReferencesFromAst,
  resolveExtractedReferences,
  scoreReferenceConfidence,
  type ExtractedAstReference,
  type ReferenceResolutionIndex,
  type ResolvedAstReference,
} from "../symbols/referenceExtractor";
import { DEPENDENCY_INDEX_STAGE_ID } from "./dependencyIndexStage";

export const REFERENCE_INDEX_STAGE_ID = "reference-index";
export const REFERENCE_INDEX_STAGE_VERSION = 5;
export const REFERENCE_EXTRACTOR_VERSION = 4;
export const REFERENCE_RESOLVER_VERSION = 3;

export { AstArtifactValidationError as ReferenceAstUnavailableError };

const STORAGE_PAGE_SIZE = 1_000;

async function loadAllOffsetPages<T>(
  signal: AbortSignal,
  loadPage: (offset: number, limit: number) => Promise<T[]>
): Promise<T[]> {
  const out: T[] = [];
  let offset = 0;
  for (;;) {
    checkAbort(signal);
    const page = await loadPage(offset, STORAGE_PAGE_SIZE);
    out.push(...page);
    if (page.length < STORAGE_PAGE_SIZE) return out;
    offset += page.length;
  }
}

const DEFAULT_BATCH_SIZE = 100;
const MAX_REFS_PER_BATCH = 15_000;
const MAX_CANDIDATE_JSON_BYTES = 15_000;

const CODE_EXTENSIONS = new Set([
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
]);

export interface ReferenceIndexStageOptions {
  batchSize?: number;
  maxDecompressedAstBytes?: number;
  extractorVersion?: number;
  resolverVersion?: number;
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new StageCancelledError(REFERENCE_INDEX_STAGE_ID);
  }
}

function normalizeExtension(relPath: string): string {
  const base = path.posix.basename(relPath);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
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

function matchesReferenceChange(change: ChangeEventInput): InvalidationDecision {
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

  if (CODE_EXTENSIONS.has(normalizeExtension(change.path))) {
    return {
      invalidate: true,
      affectedPaths: [change.path],
    };
  }

  return { invalidate: false };
}

function makeReferenceId(fileId: number, r: ResolvedAstReference): string {
  const raw = `${fileId}:${r.line}:${r.startOffset}:${r.endOffset}:${r.refKind}:${r.provenance}:${r.sourceName}:${r.qualifierName ?? ""}:${r.callbackPropName ?? ""}`;
  return createHash("sha1").update(raw).digest("hex");
}

function findFromSymbol(
  fileSymbols: StoredSymbolRecord[],
  fromSymbolName: string | null,
  fromSymbolLine: number | null
): StoredSymbolRecord | undefined {
  if (!fromSymbolName) return undefined;
  if (fromSymbolLine != null) {
    const exact = fileSymbols.find(
      (s) => s.name === fromSymbolName && s.startLine === fromSymbolLine
    );
    if (exact) return exact;
  }
  return fileSymbols.find((s) => s.name === fromSymbolName);
}

function mapResolvedToInput(
  fileId: number,
  r: ResolvedAstReference,
  fileSymbols: StoredSymbolRecord[]
): SymbolReferenceInput {
  const fromSym = findFromSymbol(fileSymbols, r.fromSymbolName, r.fromSymbolLine);
  return {
    referenceId: makeReferenceId(fileId, r),
    fromSymbolId: fromSym?.symbolId ?? undefined,
    fromSymbolName: r.fromSymbolName ?? fromSym?.name ?? undefined,
    fromSymbolLine: r.fromSymbolLine ?? fromSym?.startLine ?? undefined,
    targetFileId: r.targetFileId ?? undefined,
    targetSymbolId: r.targetSymbolId ?? undefined,
    targetSymbolName: r.targetSymbolName ?? undefined,
    refKind: r.refKind,
    resolutionStatus: r.status,
    targetResolutionKind: r.targetResolutionKind ?? undefined,
    provenance: r.provenance,
    confidence: scoreReferenceConfidence(r.status, r.reason),
    resolutionReason: r.reason,
    sourceName: r.sourceName,
    qualifierName: r.qualifierName ?? undefined,
    callbackPropName: r.callbackPropName ?? undefined,
    isShadowedRoot: Boolean(r.shadowedRoot),
    candidateCount: r.candidateCount ?? 0,
    candidateTargetsJson: undefined,
    startOffset: r.startOffset,
    endOffset: r.endOffset,
    line: r.line,
  };
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let idx = 0;
  const n = Math.min(concurrency, items.length);
  const runners = Array.from({ length: n }, async () => {
    while (idx < items.length) {
      checkAbort(signal);
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export function createReferenceIndexStage(
  options: ReferenceIndexStageOptions = {}
): IndexStage {
  const batchSize = Math.max(1, Math.min(200, options.batchSize ?? DEFAULT_BATCH_SIZE));
  const maxDecompressedAstBytes =
    options.maxDecompressedAstBytes ?? MAX_DECOMPRESSED_AST_BYTES;
  const extractorVersion = options.extractorVersion ?? REFERENCE_EXTRACTOR_VERSION;
  const resolverVersion = options.resolverVersion ?? REFERENCE_RESOLVER_VERSION;

  return {
    id: REFERENCE_INDEX_STAGE_ID,
    version: REFERENCE_INDEX_STAGE_VERSION,
    dependencies: [DEPENDENCY_INDEX_STAGE_ID],
    priority: 35,
    resourceProfile: {
      workloadKind: "cpu",
      estimatedMemoryBytes: 32 * 1024 * 1024,
      maxBatchSize: batchSize,
      maxConcurrentStorageOps: 1,
    },
    invalidationPolicy: {
      invalidateOnRescan: true,
      watchedFiles: ["package.json", "tsconfig.json", "jsconfig.json"],
      watchedExtensions: Array.from(CODE_EXTENSIONS),
      matchesChange: ({ change }) => matchesReferenceChange(change),
    },
    computeFingerprintInput(ctx: StageFingerprintContext) {
      const depUpstream = ctx.upstreamOutputs.get(DEPENDENCY_INDEX_STAGE_ID);
      return {
        stageVersion: REFERENCE_INDEX_STAGE_VERSION,
        extractorVersion,
        resolverVersion,
        batchSize,
        dependencyStageRevision: depUpstream?.outputRevision ?? 0,
        dependencyStageFingerprint: depUpstream?.inputFingerprint ?? "",
      };
    },

    async execute(context: IndexStageContext): Promise<IndexStageResult> {
      const started = performance.now();
      checkAbort(context.signal);

      // 1. Load all parsed files (paginated)
      const parsedFiles: StoredParseResultRecord[] = [];
      let parseOffset = 0;
      const pageLimit = 500;
      while (true) {
        checkAbort(context.signal);
        const page = await context.storage.listParseResults({
          status: "completed",
          limit: pageLimit,
          offset: parseOffset,
        });
        parsedFiles.push(...page);
        if (page.length < pageLimit) break;
        parseOffset += page.length;
      }

      const parsedByFileId = new Map<number, StoredParseResultRecord>();
      for (const p of parsedFiles) {
        parsedByFileId.set(p.fileId, p);
      }

      // 2. Load existing reference_index_files state (paginated)
      const existingRefState = new Map<number, ReferenceIndexFileRecord>();
      let refAfterId = 0;
      while (true) {
        checkAbort(context.signal);
        const page = await context.storage.listReferenceIndexFiles(
          undefined,
          refAfterId,
          pageLimit
        );
        for (const r of page) {
          existingRefState.set(r.fileId, r);
          if (r.fileId > refAfterId) refAfterId = r.fileId;
        }
        if (page.length < pageLimit) break;
      }

      // 3. Delete orphan reference rows for files no longer in parsed set
      const orphanFileIds: number[] = [];
      for (const fid of existingRefState.keys()) {
        if (!parsedByFileId.has(fid)) {
          orphanFileIds.push(fid);
        }
      }
      if (orphanFileIds.length > 0) {
        for (let i = 0; i < orphanFileIds.length; i += 200) {
          checkAbort(context.signal);
          await context.storage.deleteReferencesByFileIds(
            orphanFileIds.slice(i, i + 200)
          );
        }
      }

      // 4. Determine initial dirty set (missing, stale, needs_indexing, failed, parse changed, or version mismatch)
      const dirtySet = new Set<number>();
      for (const p of parsedFiles) {
        const ex = existingRefState.get(p.fileId);
        if (
          !ex ||
          ex.indexStatus !== "indexed" ||
          ex.parseFingerprint !== p.parseFingerprint ||
          ex.extractorVersion !== extractorVersion ||
          ex.resolverVersion !== resolverVersion
        ) {
          dirtySet.add(p.fileId);
        }
      }

      const decodeRequiredArtifact = decodeValidatedAstArtifact;

      // A completed parse must always have a valid, compatible AST. Validate every required
      // artifact before publishing success so corruption cannot masquerade as zero references.
      const validatedDirtyDocs = new Map<number, NormalizedAstDocument>();
      const validationConcurrency = 1;
      await runWithConcurrency(
        parsedFiles,
        validationConcurrency,
        context.signal,
        async (parsed) => {
          const artifact = await context.storage.getAstArtifactByFileId(parsed.fileId);
          const doc = decodeRequiredArtifact(parsed, artifact, maxDecompressedAstBytes);
          if (dirtySet.has(parsed.fileId)) validatedDirtyDocs.set(parsed.fileId, doc);
        }
      );

      if (dirtySet.size === 0) {
        return {
          outputRevision: context.inputRevision,
          checkpointMeta: JSON.stringify({
            extractorVersion,
            resolverVersion,
            totalParsedFiles: parsedFiles.length,
            dirtyFiles: 0,
          }),
          metrics: {
            totalParsedFiles: parsedFiles.length,
            dirtyFiles: 0,
            orphansCleared: orphanFileIds.length,
            referencesPersisted: 0,
          },
        };
      }

      // 5. Load file path lookup for resolution
      const filePathById = new Map<number, string>();
      const fileIdByPath = new Map<string, number>();
      let cursorAfter = 0;
      while (true) {
        checkAbort(context.signal);
        const page = await context.storage.listFilesCursor({
          afterFileId: cursorAfter,
          limit: pageLimit,
        });
        for (const f of page) {
          if (f.entryType !== "directory") {
            filePathById.set(f.fileId, f.relativePath);
            fileIdByPath.set(f.relativePath, f.fileId);
          }
          if (f.fileId > cursorAfter) cursorAfter = f.fileId;
        }
        if (page.length < pageLimit) break;
      }

      // 6. Data caches for loaded files
      const symbolsByFileId = new Map<number, StoredSymbolRecord[]>();
      const depsByImporterFileId = new Map<number, StoredDependencyRecord[]>();
      const exportsByFileId = new Map<number, StoredModuleExportRecord[]>();
      const docsByFileId = new Map<number, NormalizedAstDocument>();

      const loadFileData = async (fid: number): Promise<void> => {
        if (symbolsByFileId.has(fid)) return;
        const validatedDoc = validatedDirtyDocs.get(fid);
        const [syms, deps, exps, artifact] = await Promise.all([
          loadAllOffsetPages(context.signal, (offset, limit) =>
            context.storage.getSymbolsByFileId(fid, { limit, offset })
          ),
          loadAllOffsetPages(context.signal, (offset, limit) =>
            context.storage.getFileDependencies(fid, { limit, offset })
          ),
          loadAllOffsetPages(context.signal, (offset, limit) =>
            context.storage.getExportsByFileId(fid, { limit, offset })
          ),
          validatedDoc
            ? Promise.resolve(null)
            : context.storage.getAstArtifactByFileId(fid),
        ]);
        symbolsByFileId.set(fid, syms);
        depsByImporterFileId.set(fid, deps);
        exportsByFileId.set(fid, exps);
        const parseRecord = parsedByFileId.get(fid);
        if (!parseRecord) {
          throw new AstArtifactValidationError(fid, "incompatible", "parse row absent");
        }
        docsByFileId.set(
          fid,
          validatedDoc ?? decodeRequiredArtifact(parseRecord, artifact, maxDecompressedAstBytes)
        );
      };
      const storageConcurrency = Math.max(
        1,
        Math.min(8, context.resourceBudget.maxConcurrentStorageOps)
      );

      // 7. For small incremental updates, check export-surface changes on dirty files and propagate
      //    reverse-importer closure (handles barrel/re-export chains & cycles cleanly).
      const isIncremental = dirtySet.size < Math.max(20, parsedFiles.length * 0.25);
      if (isIncremental) {
        const initialDirty = Array.from(dirtySet);
        await runWithConcurrency(initialDirty, storageConcurrency, context.signal, loadFileData);

        const queue: number[] = [];
        const visitedReverse = new Set<number>();
        for (const fid of initialDirty) {
          const prev = existingRefState.get(fid);
          const newFp = computeFileExportSurfaceFingerprint(
            docsByFileId.get(fid),
            depsByImporterFileId.get(fid) ?? [],
            exportsByFileId.get(fid) ?? [],
            symbolsByFileId.get(fid) ?? []
          );
          if (!prev || prev.exportSurfaceFingerprint !== newFp) {
            queue.push(fid);
            visitedReverse.add(fid);
          }
        }

        while (queue.length > 0) {
          checkAbort(context.signal);
          const cur = queue.shift()!;
          let offset = 0;
          for (;;) {
            const dependents = await context.storage.getFileDependents(cur, {
              limit: STORAGE_PAGE_SIZE,
              offset,
            });
            for (const d of dependents) {
              const importerId = d.importerFileId;
              if (!parsedByFileId.has(importerId)) continue;
              dirtySet.add(importerId);
              if (!visitedReverse.has(importerId)) {
                visitedReverse.add(importerId);
                queue.push(importerId);
              }
            }
            if (dependents.length < STORAGE_PAGE_SIZE) break;
            offset += dependents.length;
          }
        }

        // Load forward dependency closure for all dirty files so barrel/import resolution is exact
        const forwardVisited = new Set<number>(dirtySet);
        const forwardQueue = Array.from(dirtySet);
        while (forwardQueue.length > 0) {
          checkAbort(context.signal);
          const cur = forwardQueue.shift()!;
          await loadFileData(cur);
          const deps = depsByImporterFileId.get(cur) ?? [];
          for (const d of deps) {
            if (
              d.targetFileId != null &&
              parsedByFileId.has(d.targetFileId) &&
              !forwardVisited.has(d.targetFileId)
            ) {
              forwardVisited.add(d.targetFileId);
              forwardQueue.push(d.targetFileId);
            }
          }
        }
      } else {
        // Cold / bulk indexing: load all parsed files
        const allFids = parsedFiles.map((p) => p.fileId);
        await runWithConcurrency(allFids, storageConcurrency, context.signal, loadFileData);
      }

      const resolutionIndex: ReferenceResolutionIndex = {
        symbolsByFileId,
        depsByImporterFileId,
        exportsByFileId,
        docsByFileId,
        filePathById,
        fileIdByPath,
      };

      // 8. Extract & resolve references for dirty files, and persist atomically in batches
      const dirtyIds = Array.from(dirtySet).sort((a, b) => a - b);
      let processedCount = 0;
      let totalRefsPersisted = 0;
      let totalNoiseSkipped = 0;
      let batch: FileReferenceBundleInput[] = [];
      let batchRefsCount = 0;

      const flushBatch = async () => {
        if (batch.length === 0) return;
        checkAbort(context.signal);
        const res = await context.storage.replaceFileReferencesBatch(batch);
        totalRefsPersisted += res.referencesPersisted;
        totalNoiseSkipped += res.noiseSkipped;
        batch = [];
        batchRefsCount = 0;
      };

      for (const fid of dirtyIds) {
        checkAbort(context.signal);
        const parsed = parsedByFileId.get(fid);
        if (!parsed) continue;

        const doc = docsByFileId.get(fid);
        const syms = symbolsByFileId.get(fid) ?? [];
        const deps = depsByImporterFileId.get(fid) ?? [];
        const exps = exportsByFileId.get(fid) ?? [];

        const exportSurfaceFingerprint = computeFileExportSurfaceFingerprint(
          doc,
          deps,
          exps,
          syms
        );

        let refsInput: SymbolReferenceInput[] = [];
        if (doc) {
          const extracted: ExtractedAstReference[] = extractReferencesFromAst(doc, fid, syms);
          const resolved: ResolvedAstReference[] = resolveExtractedReferences(
            extracted,
            resolutionIndex
          );
          refsInput = resolved.map((r) => mapResolvedToInput(fid, r, syms));
        }

        if (batch.length >= batchSize || (batch.length > 0 && batchRefsCount + refsInput.length > MAX_REFS_PER_BATCH)) {
          await flushBatch();
        }

        batch.push({
          fileId: fid,
          parseFingerprint: parsed.parseFingerprint,
          exportSurfaceFingerprint,
          extractorVersion,
          resolverVersion,
          indexStatus: "indexed",
          references: refsInput,
        });
        batchRefsCount += refsInput.length;
        processedCount += 1;

        context.reportProgress({
          processed: processedCount,
          total: dirtyIds.length,
          message: `Indexed references for ${processedCount}/${dirtyIds.length} files`,
        });
      }

      await flushBatch();

      return {
        outputRevision: context.inputRevision,
        checkpointMeta: JSON.stringify({
          extractorVersion,
          resolverVersion,
          totalParsedFiles: parsedFiles.length,
          dirtyFiles: dirtyIds.length,
          referencesPersisted: totalRefsPersisted,
        }),
        metrics: {
          totalParsedFiles: parsedFiles.length,
          dirtyFiles: dirtyIds.length,
          orphansCleared: orphanFileIds.length,
          referencesPersisted: totalRefsPersisted,
          noiseSkipped: totalNoiseSkipped,
          durationMs: Math.round(performance.now() - started),
        },
      };
    },
  };
}
