import type { StageStorageFacade } from "../stageTypes";
import { DEFAULT_MAX_SOURCE_FILE_BYTES, readBoundedSourceFile } from "../stages/sourceReader";
import { isSensitivePath, redactSensitiveText } from "../../security/secretRedactor";

export interface ExcerptReadRequest {
  fileId: number;
  relativePath: string;
  startLine?: number;
  endLine?: number;
  associatedSymbolIds?: string[];
  kind?: "source" | "documentation";
  expectedContentHash?: string | null;
  maxBytes?: number;
  allowStaleFallback?: boolean;
}

export interface ExcerptReadOutcome {
  ok: boolean;
  stale: boolean;
  skippedReason?: string;
  fileId: number;
  relativePath: string;
  startLine: number;
  endLine: number;
  sourceFingerprint: string | null;
  text: string;
  bytesRead: number;
  redaction: {
    redacted: boolean;
    redactionCount: number;
    categories: string[];
  };
}

/**
 * Safely reads, verifies against indexed fingerprints, extracts line ranges, and redacts secrets
 * from project source or documentation files without leaving large buffers resident.
 */
export async function readVerifiedRedactedExcerpt(
  canonicalRoot: string,
  storage: StageStorageFacade,
  req: ExcerptReadRequest,
  onStaleDetected?: (relativePath: string) => void
): Promise<ExcerptReadOutcome> {
  const maxBytes = Math.min(req.maxBytes ?? DEFAULT_MAX_SOURCE_FILE_BYTES, DEFAULT_MAX_SOURCE_FILE_BYTES);

  const fileRec = await storage.getFileByPath(req.relativePath);
  if (!fileRec || fileRec.fileId !== req.fileId) {
    return {
      ok: false,
      stale: true,
      skippedReason: "file_not_in_index",
      fileId: req.fileId,
      relativePath: req.relativePath,
      startLine: req.startLine ?? 1,
      endLine: req.endLine ?? 1,
      sourceFingerprint: null,
      text: "",
      bytesRead: 0,
      redaction: { redacted: false, redactionCount: 0, categories: [] },
    };
  }

  const classifications = await storage.getClassificationsByFileIds([req.fileId]);
  const cls = classifications[0] ?? null;

  if (isSensitivePath(req.relativePath, cls?.artifactKind ?? null)) {
    return {
      ok: false,
      stale: false,
      skippedReason: "excluded_sensitive_file",
      fileId: req.fileId,
      relativePath: req.relativePath,
      startLine: 1,
      endLine: 1,
      sourceFingerprint: null,
      text: "",
      bytesRead: 0,
      redaction: { redacted: true, redactionCount: 1, categories: ["sensitive_file_excluded"] },
    };
  }

  const readRes = await readBoundedSourceFile(canonicalRoot, req.relativePath, maxBytes);
  if (readRes.kind === "missing") {
    onStaleDetected?.(req.relativePath);
    return {
      ok: false,
      stale: true,
      skippedReason: "file_missing_on_disk",
      fileId: req.fileId,
      relativePath: req.relativePath,
      startLine: 1,
      endLine: 1,
      sourceFingerprint: null,
      text: "",
      bytesRead: 0,
      redaction: { redacted: false, redactionCount: 0, categories: [] },
    };
  }
  if (readRes.kind !== "ok") {
    return {
      ok: false,
      stale: false,
      skippedReason: readRes.reason,
      fileId: req.fileId,
      relativePath: req.relativePath,
      startLine: 1,
      endLine: 1,
      sourceFingerprint: null,
      text: "",
      bytesRead: 0,
      redaction: { redacted: false, redactionCount: 0, categories: [] },
    };
  }

  // Verify content hash against ParseResult (for source code) or explicit/indexed hash
  let expectedHash = req.expectedContentHash ?? null;
  if (!expectedHash) {
    const parses = await storage.getParseResultsByFileIds([req.fileId]);
    if (parses[0]?.contentHash) {
      expectedHash = parses[0].contentHash;
    } else if (fileRec.contentHash) {
      expectedHash = fileRec.contentHash;
    }
  }

  const isStale = expectedHash !== null && expectedHash !== readRes.contentHash;
  if (isStale) {
    onStaleDetected?.(req.relativePath);
    if (!req.allowStaleFallback) {
      return {
        ok: false,
        stale: true,
        skippedReason: "stale_source_fingerprint_mismatch",
        fileId: req.fileId,
        relativePath: req.relativePath,
        startLine: req.startLine ?? 1,
        endLine: req.endLine ?? 1,
        sourceFingerprint: readRes.contentHash,
        text: "",
        bytesRead: readRes.sizeBytes,
        redaction: { redacted: false, redactionCount: 0, categories: [] },
      };
    }
  }

  const lines = readRes.text.split(/\r?\n/);
  const totalLines = lines.length;
  const rawStart = Math.max(1, req.startLine ?? 1);
  const rawEnd = Math.min(totalLines, Math.max(rawStart, req.endLine ?? Math.min(totalLines, rawStart + 79)));
  const snippetRaw = lines.slice(rawStart - 1, rawEnd).join("\n");
  const redacted = redactSensitiveText(snippetRaw);

  return {
    ok: true,
    stale: isStale,
    fileId: req.fileId,
    relativePath: req.relativePath,
    startLine: rawStart,
    endLine: rawEnd,
    sourceFingerprint: readRes.contentHash,
    text: redacted.text,
    bytesRead: readRes.sizeBytes,
    redaction: {
      redacted: redacted.redacted,
      redactionCount: redacted.redactionCount,
      categories: redacted.categories,
    },
  };
}
