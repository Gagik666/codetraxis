import crypto from "node:crypto";
import path from "node:path";
import type {
  FileSymbolBundleInput,
  SymbolCandidateRecord,
} from "../../../native/codetraxisCore";
import {
  AST_NORMALIZATION_VERSION,
  MAX_DECOMPRESSED_AST_BYTES,
  decodeAstDocument,
} from "../parsers/parserTypes";
import { StageCancelledError } from "../stageErrors";
import type {
  ChangeEventInput,
  IndexStage,
  IndexStageContext,
  IndexStageResult,
  InvalidationDecision,
  StageFingerprintContext,
} from "../stageTypes";
import { SOURCE_PARSING_STAGE_ID } from "./sourceParsingStage";
import {
  SYMBOL_EXTRACTOR_VERSION,
  extractSymbolsFromAst,
} from "../symbols/symbolExtractor";

export const SYMBOL_INDEX_STAGE_ID = "symbol-index";
export const SYMBOL_INDEX_STAGE_VERSION = 1;
const DEFAULT_SYMBOL_BATCH_SIZE = 150;
const SOURCE_EXTENSIONS = new Set([
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
]);

export interface SymbolIndexStageOptions {
  extractorVersion?: number;
  batchSize?: number;
  maxDecompressedAstBytes?: number;
}

function buildSymbolInputFingerprint(
  candidate: SymbolCandidateRecord,
  extractorVersion: number,
  maxDecompressedAstBytes: number
): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        parseFingerprint: candidate.parseFingerprint,
        parserId: candidate.parserId,
        parserVersion: candidate.parserVersion,
        astNormalizationVersion: candidate.astNormalizationVersion,
        extractorVersion,
        maxDecompressedAstBytes,
      })
    )
    .digest("hex")
    .slice(0, 32);
}

function isAbortSignalActive(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new StageCancelledError(SYMBOL_INDEX_STAGE_ID);
  }
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

export class SymbolIndexStage implements IndexStage {
  public readonly id = SYMBOL_INDEX_STAGE_ID;
  public readonly version = SYMBOL_INDEX_STAGE_VERSION;
  public readonly dependencies = [SOURCE_PARSING_STAGE_ID];
  public readonly priority = 40;
  public readonly resourceProfile = {
    workloadKind: "cpu" as const,
    estimatedMemoryBytes: 32 * 1024 * 1024,
    maxBatchSize: DEFAULT_SYMBOL_BATCH_SIZE,
    maxConcurrentStorageOps: 2,
  };

  public readonly invalidationPolicy = {
    invalidateOnGitignore: true,
    invalidateOnRescan: true,
    matchesChange: ({ change }: { change: ChangeEventInput }): InvalidationDecision => {
      if (change.kind === "rescan") {
        return {
          invalidate: true,
          fullReset: true,
          reason: "symbol-index:rescan",
        };
      }
      if (change.kind === "rename" && change.oldPath) {
        return {
          invalidate: true,
          affectedPaths: [change.path],
          renames: [{ oldPath: change.oldPath, newPath: change.path }],
          reason: `symbol-index:rename:${change.path}`,
        };
      }
      const ext = path.extname(change.path).replace(/^\./, "").toLowerCase();
      if (
        ext === "" ||
        SOURCE_EXTENSIONS.has(ext) ||
        change.isDir ||
        change.kind === "unlink" ||
        change.kind === "unlinkDir"
      ) {
        return {
          invalidate: true,
          affectedPaths: [change.path],
          reason: `symbol-index:${change.kind}:${change.path}`,
        };
      }
      return { invalidate: false };
    },
  };

  private readonly extractorVersion: number;
  private readonly batchSize: number;
  private readonly maxDecompressedAstBytes: number;

  constructor(options: SymbolIndexStageOptions = {}) {
    this.extractorVersion = options.extractorVersion ?? SYMBOL_EXTRACTOR_VERSION;
    this.batchSize = Math.min(
      Math.max(1, options.batchSize ?? DEFAULT_SYMBOL_BATCH_SIZE),
      500
    );
    this.maxDecompressedAstBytes =
      options.maxDecompressedAstBytes ?? MAX_DECOMPRESSED_AST_BYTES;
  }

  public computeFingerprintInput(
    context: StageFingerprintContext
  ): Record<string, unknown> {
    const parsing = context.upstreamOutputs.get(SOURCE_PARSING_STAGE_ID);
    return {
      stageVersion: this.version,
      extractorVersion: this.extractorVersion,
      astNormalizationVersion: AST_NORMALIZATION_VERSION,
      maxDecompressedAstBytes: this.maxDecompressedAstBytes,
      parsingRevision: parsing?.outputRevision ?? 0,
      parsingFingerprint: parsing?.inputFingerprint ?? "",
    };
  }

  public async execute(context: IndexStageContext): Promise<IndexStageResult> {
    isAbortSignalActive(context.signal);

    const metrics: Record<string, number> = {
      candidatesScanned: 0,
      filesExtracted: 0,
      filesReused: 0,
      filesCleared: 0,
      filesSkippedNonCompleted: 0,
      astDecodeFailed: 0,
      symbolsExtracted: 0,
      importsExtracted: 0,
      exportsExtracted: 0,
      batchesCommitted: 0,
    };

    const scope = context.invalidationScope;
    const isIncremental =
      !scope.fullReset &&
      (scope.affectedPaths.length > 0 || (scope.renames?.length ?? 0) > 0);

    if (isIncremental) {
      const targetPaths = Array.from(
        new Set([
          ...scope.affectedPaths,
          ...(scope.renames ?? []).map((r) => r.newPath),
        ])
      );
      await this.processSpecificPaths(context, targetPaths, metrics);
    } else {
      await this.processFullCursor(context, metrics);
    }

    const checkpointMeta = JSON.stringify({
      stageVersion: this.version,
      extractorVersion: this.extractorVersion,
      mode: isIncremental ? "incremental" : "full",
      filesExtracted: metrics.filesExtracted,
      filesReused: metrics.filesReused,
      filesCleared: metrics.filesCleared,
      symbolsExtracted: metrics.symbolsExtracted,
      importsExtracted: metrics.importsExtracted,
      exportsExtracted: metrics.exportsExtracted,
    });

    return {
      outputRevision: context.inputRevision,
      checkpointMeta,
      metrics,
    };
  }

  private async processSpecificPaths(
    context: IndexStageContext,
    targetPaths: string[],
    metrics: Record<string, number>
  ): Promise<void> {
    const chunkSize = this.batchSize;
    for (let i = 0; i < targetPaths.length; i += chunkSize) {
      isAbortSignalActive(context.signal);
      const pathSlice = targetPaths.slice(i, i + chunkSize);
      const lookup = await context.storage.getFilesByPaths(pathSlice);
      const files = lookup.records.filter((r) => r.entryType === "file");
      if (files.length === 0) continue;

      const fileIds = files.map((f) => f.fileId);
      const parseRows = await context.storage.getParseResultsByFileIds(fileIds);
      const parseById = new Map(parseRows.map((p) => [p.fileId, p]));

      const candidates: SymbolCandidateRecord[] = [];
      const nonParsedIds: number[] = [];

      for (const f of files) {
        const pr = parseById.get(f.fileId);
        if (!pr) {
          nonParsedIds.push(f.fileId);
          continue;
        }
        candidates.push({
          fileId: f.fileId,
          relativePath: f.relativePath,
          parseStatus: pr.status,
          parserId: pr.parserId,
          parserVersion: pr.parserVersion,
          astNormalizationVersion: pr.astNormalizationVersion,
          parseLanguage: pr.language,
          parseFingerprint: pr.parseFingerprint,
          parsedAtMs: pr.parsedAtMs,
          indexedParseFingerprint: null,
          indexedExtractorVersion: null,
          indexedInputFingerprint: null,
        });
      }

      if (nonParsedIds.length > 0) {
        const del = await context.storage.deleteSymbolsByFileIds(nonParsedIds);
        metrics.filesCleared += del.deleted;
      }

      if (candidates.length > 0) {
        await this.processCandidateBatch(context, candidates, true, metrics);
      }

      context.reportProgress({
        processedItems: Math.min(i + chunkSize, targetPaths.length),
        totalItems: targetPaths.length,
        createdItems: metrics.filesExtracted,
        reusedItems: metrics.filesReused,
        skippedItems: metrics.filesSkippedNonCompleted,
        failedItems: metrics.astDecodeFailed,
        warningsCount: metrics.astDecodeFailed,
        deletedItems: metrics.filesCleared,
        phase: "incremental-symbol-index",
      });
      await yieldToEventLoop();
    }
  }

  private async processFullCursor(
    context: IndexStageContext,
    metrics: Record<string, number>
  ): Promise<void> {
    let afterFileId = 0;
    const limit = Math.min(this.batchSize, context.resourceBudget.maxBatchSize);

    for (;;) {
      isAbortSignalActive(context.signal);
      const candidates = await context.storage.listSymbolCandidatesCursor({
        afterFileId,
        limit,
      });
      if (candidates.length === 0) {
        break;
      }

      afterFileId = candidates[candidates.length - 1]!.fileId;
      await this.processCandidateBatch(context, candidates, false, metrics);

      context.reportProgress({
        processedItems: metrics.candidatesScanned,
        createdItems: metrics.filesExtracted,
        reusedItems: metrics.filesReused,
        skippedItems: metrics.filesSkippedNonCompleted,
        failedItems: metrics.astDecodeFailed,
        warningsCount: metrics.astDecodeFailed,
        deletedItems: metrics.filesCleared,
        phase: "cursor-symbol-index",
      });
      await yieldToEventLoop();
    }
  }

  private async processCandidateBatch(
    context: IndexStageContext,
    candidates: SymbolCandidateRecord[],
    isTargetedIncremental: boolean,
    metrics: Record<string, number>
  ): Promise<void> {
    const toWrite: FileSymbolBundleInput[] = [];
    const toDeleteIds: number[] = [];

    for (const candidate of candidates) {
      isAbortSignalActive(context.signal);
      metrics.candidatesScanned += 1;

      if (candidate.parseStatus !== "completed") {
        metrics.filesSkippedNonCompleted += 1;
        if (candidate.indexedInputFingerprint !== null || isTargetedIncremental) {
          toDeleteIds.push(candidate.fileId);
        }
        continue;
      }

      const inputFingerprint = buildSymbolInputFingerprint(
        candidate,
        this.extractorVersion,
        this.maxDecompressedAstBytes
      );

      if (
        !isTargetedIncremental &&
        candidate.indexedInputFingerprint === inputFingerprint &&
        candidate.indexedExtractorVersion === this.extractorVersion &&
        candidate.indexedParseFingerprint === candidate.parseFingerprint
      ) {
        metrics.filesReused += 1;
        continue;
      }

      if (isTargetedIncremental) {
        const probe = await context.storage.listSymbolCandidatesCursor({
          afterFileId: candidate.fileId - 1,
          limit: 1,
        });
        const existing = probe[0];
        if (
          existing &&
          existing.fileId === candidate.fileId &&
          existing.indexedInputFingerprint === inputFingerprint &&
          existing.indexedExtractorVersion === this.extractorVersion &&
          existing.indexedParseFingerprint === candidate.parseFingerprint
        ) {
          metrics.filesReused += 1;
          continue;
        }
      }

      const artifact = await context.storage.getAstArtifactByFileId(candidate.fileId);
      if (!artifact) {
        metrics.filesSkippedNonCompleted += 1;
        toDeleteIds.push(candidate.fileId);
        continue;
      }

      // Guard against stale/mismatched AST artifact versions before traversing
      if (artifact.astNormalizationVersion !== candidate.astNormalizationVersion) {
        toDeleteIds.push(candidate.fileId);
        continue;
      }

      let astDoc;
      try {
        astDoc = decodeAstDocument(
          artifact.payload,
          artifact.compression,
          this.maxDecompressedAstBytes
        );
      } catch {
        metrics.astDecodeFailed += 1;
        toDeleteIds.push(candidate.fileId);
        continue;
      }

      // Verify parse metadata consistency right before committing symbols
      const latestParse = (
        await context.storage.getParseResultsByFileIds([candidate.fileId])
      )[0];
      if (
        !latestParse ||
        latestParse.status !== "completed" ||
        latestParse.parseFingerprint !== candidate.parseFingerprint
      ) {
        metrics.filesSkippedNonCompleted += 1;
        continue;
      }

      const extracted = extractSymbolsFromAst(
        astDoc,
        context.projectId,
        candidate.fileId
      );

      metrics.filesExtracted += 1;
      metrics.symbolsExtracted += extracted.symbols.length;
      metrics.importsExtracted += extracted.imports.length;
      metrics.exportsExtracted += extracted.exports.length;

      toWrite.push({
        fileId: candidate.fileId,
        parseFingerprint: candidate.parseFingerprint,
        extractorVersion: this.extractorVersion,
        inputFingerprint,
        symbols: extracted.symbols,
        imports: extracted.imports,
        exports: extracted.exports,
      });
    }

    isAbortSignalActive(context.signal);

    if (toDeleteIds.length > 0) {
      const del = await context.storage.deleteSymbolsByFileIds(toDeleteIds);
      metrics.filesCleared += del.deleted;
    }

    if (toWrite.length > 0) {
      isAbortSignalActive(context.signal);
      await context.storage.replaceFileSymbolsBatch(toWrite);
      metrics.batchesCommitted += 1;
    }
  }
}

export function createSymbolIndexStage(
  options?: SymbolIndexStageOptions
): IndexStage {
  return new SymbolIndexStage(options);
}
