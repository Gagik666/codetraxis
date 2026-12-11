import crypto from "node:crypto";
import path from "node:path";
import type {
  ParseCandidateRecord,
  ParseResultInput,
  StoredParseResultRecord,
} from "../../../native/codetraxisCore";
import { BabelParserAdapter } from "../parsers/babelParserAdapter";
import {
  AST_NORMALIZATION_VERSION,
  MAX_DECOMPRESSED_AST_BYTES,
  ParserAdapterRegistry,
  encodeAstDocument,
  type AstCompressionMode,
  type ParseDiagnostic,
  type SupportedParseLanguage,
} from "../parsers/parserTypes";
import { decodeValidatedAstArtifact } from "../parsers/validatedAstArtifact";
import { StageCancelledError } from "../stageErrors";
import type {
  ChangeEventInput,
  IndexStage,
  IndexStageContext,
  IndexStageResult,
  InvalidationDecision,
  StageFingerprintContext,
} from "../stageTypes";
import { FILE_CLASSIFICATION_STAGE_ID } from "./fileClassificationStage";
import { PROJECT_DISCOVERY_STAGE_ID } from "./projectDiscoveryStage";
import {
  DEFAULT_MAX_SOURCE_FILE_BYTES,
  readBoundedSourceFile,
  verifySourceUnchangedBeforeCommit,
} from "./sourceReader";

export const SOURCE_PARSING_STAGE_ID = "source-parsing";
export const SOURCE_PARSING_STAGE_VERSION = 1;
const DEFAULT_PARSE_BATCH_SIZE = 200;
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

export class ParserInternalFailureError extends Error {
  public readonly code = "PARSER_INTERNAL_FAILURE";

  constructor(relativePath: string) {
    super(`Internal parser failure for '${relativePath}'`);
    this.name = "ParserInternalFailureError";
  }
}

export interface SourceParsingStageOptions {
  maxFileBytes?: number;
  batchSize?: number;
  compression?: AstCompressionMode;
  registry?: ParserAdapterRegistry;
}

type EligibilityDecision =
  | { kind: "exclude" }
  | { kind: "unclassified" }
  | { kind: "unsupported"; language: string }
  | { kind: "supported"; language: SupportedParseLanguage };

function mapClassifierLanguage(language: string | null): SupportedParseLanguage | null {
  switch (language) {
    case "JavaScript":
      return "javascript";
    case "JSX":
      return "jsx";
    case "TypeScript":
      return "typescript";
    case "TSX":
      return "tsx";
    default:
      return null;
  }
}

export function evaluateParseEligibility(
  candidate: ParseCandidateRecord
): EligibilityDecision {
  if (candidate.classifierVersion === null || candidate.fileRole === null) {
    return { kind: "unclassified" };
  }

  if (
    candidate.isGenerated ||
    candidate.isDeclaration ||
    candidate.isConfiguration ||
    candidate.fileRole === "generated" ||
    candidate.fileRole === "dependency" ||
    candidate.fileRole === "asset" ||
    candidate.fileRole === "documentation" ||
    candidate.fileRole === "declaration" ||
    candidate.fileRole === "configuration"
  ) {
    return { kind: "exclude" };
  }

  const mapped = mapClassifierLanguage(candidate.language);
  if (mapped) {
    return { kind: "supported", language: mapped };
  }

  // Non-excluded source/test/script files with other languages (Rust, Python, Go, etc.)
  // receive an explicit unsupported status rather than crashing or pretending success.
  if (
    candidate.fileRole === "source" ||
    candidate.fileRole === "test" ||
    candidate.fileRole === "script"
  ) {
    return {
      kind: "unsupported",
      language: (candidate.language ?? "unknown").toLowerCase(),
    };
  }

  return { kind: "exclude" };
}

function buildParseFingerprint(parts: {
  parserId: string;
  parserVersion: string;
  parserConfigFingerprint: string;
  astNormalizationVersion: number;
  language: string;
  status: string;
  contentHash: string | null;
  fileSizeBytes: number;
  maxFileBytes: number;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        parserId: parts.parserId,
        parserVersion: parts.parserVersion,
        parserConfigFingerprint: parts.parserConfigFingerprint,
        astNormalizationVersion: parts.astNormalizationVersion,
        language: parts.language,
        status: parts.status,
        contentHash: parts.contentHash,
        fileSizeBytes: parts.fileSizeBytes,
        maxFileBytes: parts.maxFileBytes,
      })
    )
    .digest("hex")
    .slice(0, 32);
}

function serializeDiagnostics(diagnostics: ParseDiagnostic[]): string | null {
  if (diagnostics.length === 0) return null;
  const serialized = JSON.stringify(diagnostics);
  if (serialized.length <= 32_000) return serialized;
  return JSON.stringify(diagnostics.slice(0, 8));
}

function isAbortSignalActive(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new StageCancelledError(SOURCE_PARSING_STAGE_ID);
  }
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

export function createDefaultParserRegistry(): ParserAdapterRegistry {
  const registry = new ParserAdapterRegistry();
  registry.register(new BabelParserAdapter());
  return registry;
}

export class SourceParsingStage implements IndexStage {
  public readonly id = SOURCE_PARSING_STAGE_ID;
  public readonly version = SOURCE_PARSING_STAGE_VERSION;
  public readonly dependencies = [
    PROJECT_DISCOVERY_STAGE_ID,
    FILE_CLASSIFICATION_STAGE_ID,
  ];
  public readonly priority = 30;
  public readonly resourceProfile = {
    workloadKind: "cpu" as const,
    estimatedMemoryBytes: 32 * 1024 * 1024,
    maxBatchSize: DEFAULT_PARSE_BATCH_SIZE,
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
          reason: "source-parsing:rescan",
        };
      }
      if (change.kind === "rename" && change.oldPath) {
        return {
          invalidate: true,
          affectedPaths: [change.path],
          renames: [{ oldPath: change.oldPath, newPath: change.path }],
          reason: `source-parsing:rename:${change.path}`,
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
          reason: `source-parsing:${change.kind}:${change.path}`,
        };
      }
      return { invalidate: false };
    },
  };

  private readonly maxFileBytes: number;
  private readonly batchSize: number;
  private readonly compression: AstCompressionMode;
  private readonly registry: ParserAdapterRegistry;

  constructor(options: SourceParsingStageOptions = {}) {
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_SOURCE_FILE_BYTES;
    this.batchSize = Math.min(
      Math.max(1, options.batchSize ?? DEFAULT_PARSE_BATCH_SIZE),
      1_000
    );
    this.compression = options.compression ?? "deflate";
    this.registry = options.registry ?? createDefaultParserRegistry();
  }

  public computeFingerprintInput(
    context: StageFingerprintContext
  ): Record<string, unknown> {
    const discovery = context.upstreamOutputs.get(PROJECT_DISCOVERY_STAGE_ID);
    const classification = context.upstreamOutputs.get(FILE_CLASSIFICATION_STAGE_ID);
    const adapters = this.registry
      .listAdapters()
      .map((a) => ({
        parserId: a.parserId,
        parserVersion: a.parserVersion,
        astNormalizationVersion: a.astNormalizationVersion,
        config: a.getConfigFingerprint(),
      }))
      .sort((a, b) => a.parserId.localeCompare(b.parserId));

    return {
      stageVersion: this.version,
      maxFileBytes: this.maxFileBytes,
      compression: this.compression,
      astNormalizationVersion: AST_NORMALIZATION_VERSION,
      adapters,
      discoveryRevision: discovery?.outputRevision ?? 0,
      discoveryFingerprint: discovery?.inputFingerprint ?? "",
      classificationRevision: classification?.outputRevision ?? 0,
      classificationFingerprint: classification?.inputFingerprint ?? "",
    };
  }

  public async execute(context: IndexStageContext): Promise<IndexStageResult> {
    isAbortSignalActive(context.signal);

    const metrics = {
      candidatesScanned: 0,
      parsedCompleted: 0,
      reusedCached: 0,
      syntaxErrors: 0,
      unsupported: 0,
      skippedOversized: 0,
      unreadable: 0,
      excludedDeleted: 0,
      raceSkipped: 0,
      raceRetried: 0,
      staleRecorded: 0,
      internalFailures: 0,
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
      mode: isIncremental ? "incremental" : "full",
      parsedCompleted: metrics.parsedCompleted,
      reusedCached: metrics.reusedCached,
      syntaxErrors: metrics.syntaxErrors,
      unsupported: metrics.unsupported,
      skippedOversized: metrics.skippedOversized,
      unreadable: metrics.unreadable,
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
      const classifications = await context.storage.getClassificationsByFileIds(fileIds);
      const clsById = new Map(classifications.map((c) => [c.fileId, c]));

      const candidates: ParseCandidateRecord[] = files.map((f) => {
        const cls = clsById.get(f.fileId);
        return {
          fileId: f.fileId,
          relativePath: f.relativePath,
          fileName: f.fileName,
          extension: f.extension,
          sizeBytes: f.sizeBytes,
          modifiedMs: f.modifiedMs,
          fileContentHash: f.contentHash ?? null,
          lastObservedRevision: f.lastObservedRevision,
          classifierVersion: cls?.classifierVersion ?? null,
          fileRole: cls?.fileRole ?? null,
          language: cls?.language ?? null,
          artifactKind: cls?.artifactKind ?? null,
          isGenerated: cls?.isGenerated ?? null,
          isDeclaration: cls?.isDeclaration ?? null,
          isTest: cls?.isTest ?? null,
          isConfiguration: cls?.isConfiguration ?? null,
        };
      });

      await this.processCandidateBatch(context, candidates, metrics);
      context.reportProgress({
        processedItems: Math.min(i + chunkSize, targetPaths.length),
        totalItems: targetPaths.length,
        createdItems: metrics.parsedCompleted,
        reusedItems: metrics.reusedCached,
        skippedItems: metrics.skippedOversized + metrics.unsupported + metrics.raceSkipped + metrics.excludedDeleted,
        failedItems: metrics.syntaxErrors + metrics.unreadable,
        warningsCount: metrics.syntaxErrors + metrics.skippedOversized + metrics.unreadable + metrics.unsupported,
        phase: "incremental-parse",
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
      const candidates = await context.storage.listParseCandidatesCursor({
        afterFileId,
        limit,
      });
      if (candidates.length === 0) {
        break;
      }

      afterFileId = candidates[candidates.length - 1]!.fileId;
      await this.processCandidateBatch(context, candidates, metrics);

      context.reportProgress({
        processedItems: metrics.candidatesScanned,
        createdItems: metrics.parsedCompleted,
        reusedItems: metrics.reusedCached,
        skippedItems: metrics.skippedOversized + metrics.unsupported + metrics.raceSkipped + metrics.excludedDeleted,
        failedItems: metrics.syntaxErrors + metrics.unreadable,
        warningsCount: metrics.syntaxErrors + metrics.skippedOversized + metrics.unreadable + metrics.unsupported,
        phase: "cursor-parse",
      });
      await yieldToEventLoop();
    }
  }

  private async processCandidateBatch(
    context: IndexStageContext,
    candidates: ParseCandidateRecord[],
    metrics: Record<string, number>
  ): Promise<void> {
    const fileIds = candidates.map((c) => c.fileId);
    const existingRows = await context.storage.getParseResultsByFileIds(fileIds);
    const existingById = new Map<number, StoredParseResultRecord>(
      existingRows.map((row) => [row.fileId, row])
    );

    const toUpsert: Array<{
      candidate: ParseCandidateRecord;
      record: ParseResultInput;
      expectedHash: string | null;
    }> = [];
    const toDeleteIds: number[] = [];

    for (const candidate of candidates) {
      isAbortSignalActive(context.signal);
      metrics.candidatesScanned += 1;

      const decision = evaluateParseEligibility(candidate);
      const existing = existingById.get(candidate.fileId);

      if (decision.kind === "unclassified") {
        continue;
      }

      if (decision.kind === "exclude") {
        if (existing) {
          toDeleteIds.push(candidate.fileId);
        }
        continue;
      }

      if (decision.kind === "unsupported") {
        const parseFingerprint = buildParseFingerprint({
          parserId: "none",
          parserVersion: "0",
          parserConfigFingerprint: "unsupported",
          astNormalizationVersion: AST_NORMALIZATION_VERSION,
          language: decision.language,
          status: "unsupported",
          contentHash: candidate.fileContentHash,
          fileSizeBytes: candidate.sizeBytes,
          maxFileBytes: this.maxFileBytes,
        });
        if (
          existing &&
          existing.status === "unsupported" &&
          existing.parseFingerprint === parseFingerprint
        ) {
          metrics.reusedCached += 1;
        } else {
          metrics.unsupported += 1;
          toUpsert.push({
            candidate,
            expectedHash: null,
            record: {
              fileId: candidate.fileId,
              parserId: "none",
              parserVersion: "0",
              parserConfigFingerprint: "unsupported",
              astNormalizationVersion: AST_NORMALIZATION_VERSION,
              language: decision.language,
              status: "unsupported",
              contentHash: null,
              fileSizeBytes: candidate.sizeBytes,
              modifiedMs: candidate.modifiedMs,
              parseFingerprint,
              diagnosticsJson: null,
              diagnosticsCount: 0,
              nodeCount: 0,
              parseDurationMs: 0,
              astArtifact: null,
            },
          });
        }
        continue;
      }

      const adapter = this.registry.getForLanguage(decision.language);
      if (!adapter) {
        const parseFingerprint = buildParseFingerprint({
          parserId: "none",
          parserVersion: "0",
          parserConfigFingerprint: "no-adapter",
          astNormalizationVersion: AST_NORMALIZATION_VERSION,
          language: decision.language,
          status: "unsupported",
          contentHash: null,
          fileSizeBytes: candidate.sizeBytes,
          maxFileBytes: this.maxFileBytes,
        });
        metrics.unsupported += 1;
        toUpsert.push({
          candidate,
          expectedHash: null,
          record: {
            fileId: candidate.fileId,
            parserId: "none",
            parserVersion: "0",
            parserConfigFingerprint: "no-adapter",
            astNormalizationVersion: AST_NORMALIZATION_VERSION,
            language: decision.language,
            status: "unsupported",
            contentHash: null,
            fileSizeBytes: candidate.sizeBytes,
            modifiedMs: candidate.modifiedMs,
            parseFingerprint,
            diagnosticsJson: null,
            diagnosticsCount: 0,
            nodeCount: 0,
            parseDurationMs: 0,
            astArtifact: null,
          },
        });
        continue;
      }

      const parserConfigFingerprint = adapter.getConfigFingerprint(
        decision.language,
        candidate.relativePath
      );
      const readRes = await readBoundedSourceFile(
        context.canonicalRoot,
        candidate.relativePath,
        this.maxFileBytes
      );

      if (readRes.kind === "missing") {
        if (existing) {
          toDeleteIds.push(candidate.fileId);
        }
        metrics.raceSkipped += 1;
        continue;
      }

      if (readRes.kind === "skipped_oversized") {
        const parseFingerprint = buildParseFingerprint({
          parserId: adapter.parserId,
          parserVersion: adapter.parserVersion,
          parserConfigFingerprint,
          astNormalizationVersion: adapter.astNormalizationVersion,
          language: decision.language,
          status: "skipped_oversized",
          contentHash: null,
          fileSizeBytes: readRes.sizeBytes,
          maxFileBytes: this.maxFileBytes,
        });
        if (
          existing &&
          existing.status === "skipped_oversized" &&
          existing.parseFingerprint === parseFingerprint
        ) {
          metrics.reusedCached += 1;
        } else {
          metrics.skippedOversized += 1;
          toUpsert.push({
            candidate,
            expectedHash: null,
            record: {
              fileId: candidate.fileId,
              parserId: adapter.parserId,
              parserVersion: adapter.parserVersion,
              parserConfigFingerprint,
              astNormalizationVersion: adapter.astNormalizationVersion,
              language: decision.language,
              status: "skipped_oversized",
              contentHash: null,
              fileSizeBytes: readRes.sizeBytes,
              modifiedMs: readRes.modifiedMs,
              parseFingerprint,
              diagnosticsJson: serializeDiagnostics([
                {
                  severity: "warning",
                  message: readRes.reason,
                  line: 0,
                  column: 0,
                  offset: null,
                  code: "SKIPPED_OVERSIZED",
                },
              ]),
              diagnosticsCount: 1,
              nodeCount: 0,
              parseDurationMs: 0,
              astArtifact: null,
            },
          });
        }
        continue;
      }

      if (readRes.kind === "unreadable") {
        const parseFingerprint = buildParseFingerprint({
          parserId: adapter.parserId,
          parserVersion: adapter.parserVersion,
          parserConfigFingerprint,
          astNormalizationVersion: adapter.astNormalizationVersion,
          language: decision.language,
          status: "unreadable",
          contentHash: null,
          fileSizeBytes: readRes.sizeBytes,
          maxFileBytes: this.maxFileBytes,
        });
        if (
          existing &&
          existing.status === "unreadable" &&
          existing.parseFingerprint === parseFingerprint
        ) {
          metrics.reusedCached += 1;
        } else {
          metrics.unreadable += 1;
          toUpsert.push({
            candidate,
            expectedHash: null,
            record: {
              fileId: candidate.fileId,
              parserId: adapter.parserId,
              parserVersion: adapter.parserVersion,
              parserConfigFingerprint,
              astNormalizationVersion: adapter.astNormalizationVersion,
              language: decision.language,
              status: "unreadable",
              contentHash: null,
              fileSizeBytes: readRes.sizeBytes,
              modifiedMs: readRes.modifiedMs,
              parseFingerprint,
              diagnosticsJson: serializeDiagnostics([
                {
                  severity: "error",
                  message: readRes.reason,
                  line: 0,
                  column: 0,
                  offset: null,
                  code: "UNREADABLE_SOURCE",
                },
              ]),
              diagnosticsCount: 1,
              nodeCount: 0,
              parseDurationMs: 0,
              astArtifact: null,
            },
          });
        }
        continue;
      }

      // Check existing completed/syntax_error entry by exact SHA-256 + parser config fingerprint
      if (
        existing &&
        existing.contentHash === readRes.contentHash &&
        existing.parserId === adapter.parserId &&
        existing.parserVersion === adapter.parserVersion &&
        existing.parserConfigFingerprint === parserConfigFingerprint &&
        existing.astNormalizationVersion === adapter.astNormalizationVersion &&
        existing.language === decision.language &&
        (existing.status === "completed" || existing.status === "syntax_error")
      ) {
        if (existing.status === "syntax_error") {
          metrics.reusedCached += 1;
          continue;
        }
        const artifact = await context.storage.getAstArtifactByFileId(candidate.fileId);
        try {
          decodeValidatedAstArtifact(existing, artifact, MAX_DECOMPRESSED_AST_BYTES);
          metrics.reusedCached += 1;
          continue;
        } catch {
          // Reparse a missing, corrupt, or incompatible completed artifact.
        }
      }

      // Parse source (with automatic bounded retry if concurrent file write occurred during parsing)
      let currentRead = readRes;
      let parsedRecord: ParseResultInput | null = null;
      let commitExpectedHash: string | null = currentRead.contentHash;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        isAbortSignalActive(context.signal);

        let parsed;
        try {
          parsed = adapter.parse({
            relativePath: candidate.relativePath,
            language: decision.language,
            sourceText: currentRead.text,
            contentHash: currentRead.contentHash,
          });
        } catch {
          metrics.internalFailures += 1;
          throw new ParserInternalFailureError(candidate.relativePath);
        }

        if (parsed.status === "failed") {
          metrics.internalFailures += 1;
          throw new ParserInternalFailureError(candidate.relativePath);
        }

        const verification = await verifySourceUnchangedBeforeCommit(
          context.canonicalRoot,
          candidate.relativePath,
          currentRead.contentHash,
          this.maxFileBytes
        );

        if (verification.matches) {
          const diagnosticsJson = serializeDiagnostics(parsed.diagnostics);
          const parseFingerprint = buildParseFingerprint({
            parserId: parsed.parserId,
            parserVersion: parsed.parserVersion,
            parserConfigFingerprint: parsed.parserConfigFingerprint,
            astNormalizationVersion: parsed.astNormalizationVersion,
            language: parsed.language,
            status: parsed.status,
            contentHash: currentRead.contentHash,
            fileSizeBytes: currentRead.sizeBytes,
            maxFileBytes: this.maxFileBytes,
          });

          if (parsed.status === "completed" && parsed.astDocument) {
            let encoded;
            try {
              encoded = encodeAstDocument(parsed.astDocument, this.compression);
            } catch {
              metrics.internalFailures += 1;
              throw new ParserInternalFailureError(candidate.relativePath);
            }
            metrics.parsedCompleted += 1;
            parsedRecord = {
              fileId: candidate.fileId,
              parserId: parsed.parserId,
              parserVersion: parsed.parserVersion,
              parserConfigFingerprint: parsed.parserConfigFingerprint,
              astNormalizationVersion: parsed.astNormalizationVersion,
              language: parsed.language,
              status: "completed",
              contentHash: currentRead.contentHash,
              fileSizeBytes: currentRead.sizeBytes,
              modifiedMs: currentRead.modifiedMs,
              parseFingerprint,
              diagnosticsJson,
              diagnosticsCount: parsed.diagnostics.length,
              nodeCount: parsed.nodeCount,
              parseDurationMs: parsed.durationMs,
              astArtifact: {
                astFormat: encoded.astFormat,
                astNormalizationVersion: encoded.astNormalizationVersion,
                compression: encoded.compression,
                uncompressedBytes: encoded.uncompressedBytes,
                nodeCount: encoded.nodeCount,
                payload: encoded.buffer,
              },
            };
          } else {
            metrics.syntaxErrors += 1;
            parsedRecord = {
              fileId: candidate.fileId,
              parserId: parsed.parserId,
              parserVersion: parsed.parserVersion,
              parserConfigFingerprint: parsed.parserConfigFingerprint,
              astNormalizationVersion: parsed.astNormalizationVersion,
              language: parsed.language,
              status: parsed.status,
              contentHash: currentRead.contentHash,
              fileSizeBytes: currentRead.sizeBytes,
              modifiedMs: currentRead.modifiedMs,
              parseFingerprint,
              diagnosticsJson,
              diagnosticsCount: parsed.diagnostics.length,
              nodeCount: 0,
              parseDurationMs: parsed.durationMs,
              astArtifact: null,
            };
          }
          break;
        }

        // Concurrent modification or removal detected!
        if (verification.reason === "file_deleted_during_parse") {
          metrics.raceSkipped += 1;
          parsedRecord = null;
          commitExpectedHash = null;
          break;
        }

        if (attempt === 0) {
          metrics.raceRetried += 1;
          const refreshed = await readBoundedSourceFile(
            context.canonicalRoot,
            candidate.relativePath,
            this.maxFileBytes
          );
          if (refreshed.kind !== "ok") {
            metrics.raceSkipped += 1;
            parsedRecord = null;
            commitExpectedHash = null;
            break;
          }
          currentRead = refreshed;
          commitExpectedHash = currentRead.contentHash;
        } else {
          metrics.staleRecorded += 1;
          const staleFingerprint = buildParseFingerprint({
            parserId: adapter.parserId,
            parserVersion: adapter.parserVersion,
            parserConfigFingerprint,
            astNormalizationVersion: adapter.astNormalizationVersion,
            language: decision.language,
            status: "stale",
            contentHash: null,
            fileSizeBytes: currentRead.sizeBytes,
            maxFileBytes: this.maxFileBytes,
          });
          commitExpectedHash = null;
          parsedRecord = {
            fileId: candidate.fileId,
            parserId: adapter.parserId,
            parserVersion: adapter.parserVersion,
            parserConfigFingerprint,
            astNormalizationVersion: adapter.astNormalizationVersion,
            language: decision.language,
            status: "stale",
            contentHash: null,
            fileSizeBytes: currentRead.sizeBytes,
            modifiedMs: currentRead.modifiedMs,
            parseFingerprint: staleFingerprint,
            diagnosticsJson: serializeDiagnostics([
              {
                severity: "warning",
                message: verification.reason ?? "concurrent_modification_detected",
                line: 0,
                column: 0,
                offset: null,
                code: "CONCURRENT_MODIFICATION",
              },
            ]),
            diagnosticsCount: 1,
            nodeCount: 0,
            parseDurationMs: 0,
            astArtifact: null,
          };
        }
      }

      if (parsedRecord) {
        toUpsert.push({
          candidate,
          record: parsedRecord,
          expectedHash: commitExpectedHash,
        });
      }
    }

    isAbortSignalActive(context.signal);

    if (toDeleteIds.length > 0) {
      await context.storage.deleteParseResultsByFileIds(toDeleteIds);
      metrics.excludedDeleted += toDeleteIds.length;
    }

    if (toUpsert.length > 0) {
      // Final pre-commit re-verification pass so no item whose file changed between batch loop
      // and SQLite write can persist a stale AST.
      const verifiedBatch: ParseResultInput[] = [];
      for (const item of toUpsert) {
        if (item.expectedHash) {
          const check = await verifySourceUnchangedBeforeCommit(
            context.canonicalRoot,
            item.candidate.relativePath,
            item.expectedHash,
            this.maxFileBytes
          );
          if (!check.matches) {
            metrics.staleRecorded += 1;
            verifiedBatch.push({
              ...item.record,
              status: "stale",
              contentHash: null,
              astArtifact: null,
              diagnosticsJson: serializeDiagnostics([
                {
                  severity: "warning",
                  message: check.reason ?? "stale_before_commit",
                  line: 0,
                  column: 0,
                  offset: null,
                  code: "STALE_BEFORE_COMMIT",
                },
              ]),
              diagnosticsCount: 1,
              nodeCount: 0,
            });
            continue;
          }
        }
        verifiedBatch.push(item.record);
      }

      isAbortSignalActive(context.signal);
      await context.storage.upsertParseResultsBatch(verifiedBatch);
      metrics.batchesCommitted += 1;
    }
  }
}

export function createSourceParsingStage(
  options?: SourceParsingStageOptions
): IndexStage {
  return new SourceParsingStage(options);
}
